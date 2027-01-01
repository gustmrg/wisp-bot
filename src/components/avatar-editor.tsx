import { ShuffleIcon } from "lucide-react";

import type { NewWisp } from "@/chat-data";
import type { WispAppearance } from "../../shared/wisp-appearance";
import { WispAvatar } from "@/components/chat-avatar";
import { Button } from "@/components/ui/button";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { Wisp } from "@/components/wisp";
import { cn } from "@/lib/utils";
import { AVATAR_COLORS, appearanceOptions, randomAppearance } from "@/lib/wisp-appearance";

type WispLook = Pick<NewWisp, "name" | "appearance" | "color">;

interface AvatarEditorProps {
  wisp: WispLook;
  onChange: (changes: Partial<Omit<WispLook, "name">>) => void;
}

type PictureAxis = "trail" | "body" | "eyes";
type TextAxis = "tone" | "eyeInk" | "finish" | "mark";

const PICTURE_AXES: ReadonlyArray<{ key: PictureAxis; label: string }> = [
  { key: "trail", label: "Trail" },
  { key: "body", label: "Body" },
  { key: "eyes", label: "Eyes" },
];

const TEXT_AXES: ReadonlyArray<{ key: TextAxis; label: string }> = [
  { key: "tone", label: "Tone" },
  { key: "eyeInk", label: "Eye color" },
  { key: "finish", label: "Finish" },
  { key: "mark", label: "Mark" },
];

const axisLabel = "text-dim text-sm";
// A label beside its options keeps each axis to one row.
const axisRow = "mb-2.5 grid grid-cols-[56px_minmax(0,1fr)] items-center gap-x-2";

/** Every choice of a Wisp's look, under a preview of the result. */
function AvatarEditor({ wisp, onChange }: AvatarEditorProps) {
  function selectAppearance(changes: Partial<WispAppearance>) {
    onChange({ appearance: { ...wisp.appearance, ...changes } });
  }

  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-col items-center gap-4">
        <div className="flex w-full justify-center pt-6 pb-2 [&>svg]:size-24!">
          <WispAvatar wisp={wisp} size="xl" />
        </div>
        <Button type="button" variant="outline" onClick={() => onChange(randomAppearance())}>
          <ShuffleIcon data-icon="inline-start" aria-hidden="true" />
          Random Wisp
        </Button>
      </div>
      <section aria-label="Wisp appearance">
        {PICTURE_AXES.map(({ key, label }) => (
          <div className={axisRow} key={key}>
            <span className={axisLabel}>{label}</span>
            <div
              className={cn("grid gap-1", key === "body" ? "grid-cols-6" : "grid-cols-5")}
              role="group"
              data-slot="appearance-grid"
              aria-label={`Wisp ${label.toLowerCase()}`}
            >
              {appearanceOptions(key).map((option) => {
                const selected = wisp.appearance[key] === option.value;
                return (
                  <button
                    type="button"
                    data-selected={selected}
                    className="flex h-11 items-center justify-center rounded-xl hover:bg-black/[0.045] data-[selected=true]:bg-accent data-[selected=true]:ring-2 data-[selected=true]:ring-ring dark:hover:bg-white/[0.045]"
                    aria-pressed={selected}
                    aria-label={option.label}
                    title={option.label}
                    key={option.value}
                    onClick={() => selectAppearance({ [key]: option.value })}
                  >
                    <Wisp
                      appearance={{ ...wisp.appearance, [key]: option.value }}
                      color={wisp.color}
                      name={wisp.name}
                      aria-hidden="true"
                    />
                  </button>
                );
              })}
            </div>
          </div>
        ))}
        <div className={axisRow}>
          <span className={axisLabel}>Color</span>
          <div
            className="flex w-full max-w-[300px] flex-wrap gap-x-3.5 gap-y-4"
            role="group"
            data-slot="color-grid"
            aria-label="Wisp color"
          >
            {AVATAR_COLORS.map((color) => {
              const selected = wisp.color?.toLowerCase() === color.value.toLowerCase();
              return (
                <button
                  type="button"
                  data-selected={selected}
                  className="aspect-square w-[calc((100%-70px)/6)] max-w-8 flex-none rounded-full border border-black/10 p-0 transition-opacity dark:border-white/15 duration-100 hover:opacity-80 data-[selected=true]:ring-2 data-[selected=true]:ring-ring data-[selected=true]:ring-offset-2 data-[selected=true]:ring-offset-card"
                  aria-pressed={selected}
                  aria-label={color.label}
                  title={color.label}
                  key={color.id}
                  style={{ backgroundColor: color.value }}
                  onClick={() => onChange({ color: color.value })}
                />
              );
            })}
          </div>
        </div>
        <div className="mt-4 grid gap-2.5">
          {TEXT_AXES.map(({ key, label }) => (
            <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1" key={key}>
              <span className={axisLabel}>{label}</span>
              <SegmentedControl
                label={`Wisp ${label.toLowerCase()}`}
                value={wisp.appearance[key]}
                options={appearanceOptions(key)}
                onChange={(value) => selectAppearance({ [key]: value })}
              />
            </div>
          ))}
        </div>
      </section>
    </div>
  );
}

export { AvatarEditor };
