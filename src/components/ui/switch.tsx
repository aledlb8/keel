import { cn } from "@/lib/utils"

/**
 * The on/off track every switch in Keel draws: light when on, a veil when
 * off. Only the picture — the row around it is the button (`role="switch"`),
 * so its whole label is the target and the accessible name.
 */
function SwitchTrack({ checked, className }: { checked: boolean; className?: string }) {
  return (
    <span
      aria-hidden
      data-slot="switch-track"
      className={cn(
        "relative h-5 w-9 shrink-0 rounded-full transition-colors duration-150",
        checked ? "bg-foreground" : "bg-veil-3",
        className
      )}
    >
      <span
        className={cn(
          "absolute left-0.5 top-0.5 size-4 rounded-full shadow-sm transition-transform duration-150",
          checked
            ? "translate-x-4 bg-[color:var(--keel-void)]"
            : "translate-x-0 bg-foreground/80"
        )}
      />
    </span>
  )
}

export { SwitchTrack }
