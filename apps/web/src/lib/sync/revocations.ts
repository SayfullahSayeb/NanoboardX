import { createId } from "@paralleldrive/cuid2";
import type { NanoboardXDB } from "@/lib/db/db";
import {
  bytesToBase64Url,
  decryptNbxJson,
  encryptNbxJson,
  peekNbxEnvelopeKeyVersion,
  unwrapJsonFromEcdhSender,
  wrapJsonForEcdhRecipient,
  type EcdhWrappedPayload,
} from "./crypto";
import type { SyncTransport } from "./drive-transport";
import {
  getOrCreateDeviceCryptoKeyPair,
  getWorkspaceKeyForVersion,
  installRotatedWorkspaceKey,
  rotateWorkspaceKey,
  type StoredWorkspaceKey,
} from "./workspace-key";

export interface RevocationNoticePayload {
  revocationId: string;
  workspaceId: string;
  revokedDeviceId: string;
  revokedByDeviceId: string;
  revokedAt: number;
  previousKeyVersion: number;
  newKeyVersion: number;
  /**
   * Rotated WorkspaceKey individually wrapped via ECDH P-256 for each active
   * non-revoked device's public key. The revoked device is excluded and cannot
   * decrypt the new keyVersion.
   */
  wrappedKeys: Record<string, EcdhWrappedPayload>;
}

interface WrappedRotatedKeySecret {
  newKeyVersion: number;
  newWorkspaceKeyB64: string;
}

export interface ActiveDeviceKeyTarget {
  deviceId: string;
  devicePubKey?: string;
  status: "active" | "revoked";
}

export async function revokeDeviceAndRotateKey(
  db: NanoboardXDB,
  transport: SyncTransport,
  revocationsFolderId: string,
  options: {
    targetDeviceId: string;
    myDeviceId: string;
    activeDevices: ActiveDeviceKeyTarget[];
    nowMs?: number;
  },
): Promise<{
  notice: RevocationNoticePayload;
  nextKey: StoredWorkspaceKey;
}> {
  if (options.targetDeviceId === options.myDeviceId) {
    throw new Error("Cannot revoke the current device. Use Disconnect instead.");
  }
  const now = options.nowMs ?? Date.now();
  const { previous, next } = await rotateWorkspaceKey(db);
  const revocationId = `rev_${createId()}`;
  const aad = `revocation|${revocationId}|${next.keyVersion}`;

  const wrappedKeys: Record<string, EcdhWrappedPayload> = {};
  const secret: WrappedRotatedKeySecret = {
    newKeyVersion: next.keyVersion,
    newWorkspaceKeyB64: bytesToBase64Url(next.raw),
  };

  for (const dev of options.activeDevices) {
    if (
      dev.deviceId === options.targetDeviceId ||
      dev.deviceId === options.myDeviceId ||
      dev.status === "revoked" ||
      !dev.devicePubKey
    ) {
      continue;
    }
    wrappedKeys[dev.deviceId] = await wrapJsonForEcdhRecipient(
      dev.devicePubKey,
      secret,
      aad,
    );
  }

  const notice: RevocationNoticePayload = {
    revocationId,
    workspaceId: previous.workspaceId,
    revokedDeviceId: options.targetDeviceId,
    revokedByDeviceId: options.myDeviceId,
    revokedAt: now,
    previousKeyVersion: previous.keyVersion,
    newKeyVersion: next.keyVersion,
    wrappedKeys,
  };

  // Encrypt the notice with the previous keyVersion so other active devices
  // holding the previous key can read it and unwrap their new keyVersion.
  const encrypted = await encryptNbxJson(
    "nanoboard-x-revocation",
    previous.keyVersion,
    notice,
    previous.key,
  );
  const driveId = await transport.generateFileId();
  await transport.uploadFile({
    id: driveId,
    name: `${revocationId}.nbx`,
    parentId: revocationsFolderId,
    mimeType: "application/octet-stream",
    body: encrypted,
  });

  // Mark target device as revoked locally
  const existingDev = await db.syncDevices.get(options.targetDeviceId);
  await db.syncDevices.put({
    deviceId: options.targetDeviceId,
    name: existingDev?.name,
    status: "revoked",
    lastSeenAt: existingDev?.lastSeenAt ?? now,
    ackVector: existingDev?.ackVector,
  });

  // Mark recovery key as needing refresh if one was configured on an older keyVersion
  const recVer = await db.syncMeta.get("recoveryKeyVersion");
  if (typeof recVer?.value === "number" && recVer.value < next.keyVersion) {
    await db.syncMeta.put({ key: "recoveryKeyStale", value: true });
  }

  return { notice, nextKey: next };
}

export async function processRemoteRevocations(
  db: NanoboardXDB,
  transport: SyncTransport,
  revocationsFolderId: string,
  myDeviceId: string,
  initialStoredKey: StoredWorkspaceKey,
): Promise<{
  storedKey: StoredWorkspaceKey;
  revokedDeviceIds: Set<string>;
  selfRevoked: boolean;
}> {
  const files = await transport.listFiles(revocationsFolderId);
  let storedKey = initialStoredKey;
  const revokedDeviceIds = new Set<string>();
  let selfRevoked = false;

  // Seed with any already-known local revocations
  const localDevs = await db.syncDevices.toArray();
  for (const d of localDevs) {
    if (d.status === "revoked") revokedDeviceIds.add(d.deviceId);
  }

  const notices: RevocationNoticePayload[] = [];
  for (const file of files) {
    if (!file.name.endsWith(".nbx")) continue;
    try {
      const bytes = await transport.downloadFile(file.id);
      const kv = peekNbxEnvelopeKeyVersion(bytes) ?? storedKey.keyVersion;
      const key = await getWorkspaceKeyForVersion(storedKey, kv);
      if (!key) continue;
      const { payload } = await decryptNbxJson<RevocationNoticePayload>(
        bytes,
        "nanoboard-x-revocation",
        key,
      );
      if (payload && typeof payload.revokedDeviceId === "string") {
        notices.push(payload);
      }
    } catch {
      // Unreadable notice (e.g. from a newer keyVersion we don't have)
    }
  }

  // Apply in ascending keyVersion order so chained rotations unwrap cleanly
  notices.sort((a, b) => a.newKeyVersion - b.newKeyVersion);
  const myCrypto = await getOrCreateDeviceCryptoKeyPair(db);

  for (const notice of notices) {
    revokedDeviceIds.add(notice.revokedDeviceId);
    const existingDev = await db.syncDevices.get(notice.revokedDeviceId);
    await db.syncDevices.put({
      deviceId: notice.revokedDeviceId,
      name: existingDev?.name,
      status: "revoked",
      lastSeenAt: existingDev?.lastSeenAt ?? notice.revokedAt,
      ackVector: existingDev?.ackVector,
    });

    if (notice.revokedDeviceId === myDeviceId) {
      selfRevoked = true;
      continue;
    }

    const wrappedForMe = notice.wrappedKeys?.[myDeviceId];
    if (wrappedForMe && notice.newKeyVersion > storedKey.keyVersion) {
      try {
        const aad = `revocation|${notice.revocationId}|${notice.newKeyVersion}`;
        const unwrapped = await unwrapJsonFromEcdhSender<WrappedRotatedKeySecret>(
          myCrypto.privateKey,
          myCrypto.publicKeyB64,
          wrappedForMe,
          aad,
        );
        if (
          unwrapped.newKeyVersion === notice.newKeyVersion &&
          typeof unwrapped.newWorkspaceKeyB64 === "string"
        ) {
          storedKey = await installRotatedWorkspaceKey(
            db,
            unwrapped.newWorkspaceKeyB64,
            unwrapped.newKeyVersion,
          );
        }
      } catch {
        // Unable to unwrap for this device
      }
    }
  }

  return { storedKey, revokedDeviceIds, selfRevoked };
}
