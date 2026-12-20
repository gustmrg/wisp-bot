import { InfoIcon } from "@/components/icons";
import type { ReactNode } from "react";

import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";

/** An (i) beside a title that explains it on hover or tap, so the explanation stays out of the settings body. */
export function InfoTip({ label, children }: { label: string; children: ReactNode }) {
  return (
    <Popover>
      <PopoverTrigger
        type="button"
        openOnHover
        delay={150}
        aria-label={label}
        className="inline-flex size-5 flex-none items-center justify-center rounded-full text-dim outline-none hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50 [&_svg]:size-3.5"
      >
        <InfoIcon aria-hidden="true" />
      </PopoverTrigger>
      <PopoverContent align="start" className="w-64 p-2.5 text-xs leading-relaxed">
        {children}
      </PopoverContent>
    </Popover>
  );
}
