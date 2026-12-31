import { CalendarDays } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Calendar } from "@/components/ui/calendar";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";

export function HomeCalendarButton({ today }: { today: Date }) {
  const { t } = useTranslation("home");
  const [open, setOpen] = useState(false);
  const [selected, setSelected] = useState<Date>(today);

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant="outline"
          size="icon"
          aria-label={t("calendarButton")}
          title={t("calendarButton")}
          className="shrink-0"
        >
          <CalendarDays className="size-4" aria-hidden="true" />
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-auto p-0">
        <Calendar
          mode="single"
          required
          selected={selected}
          defaultMonth={today}
          onSelect={(date) => {
            if (date) setSelected(date);
          }}
          className="bg-popover"
        />
      </PopoverContent>
    </Popover>
  );
}
