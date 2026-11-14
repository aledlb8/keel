/**
 * Toasts, always in Keel's own dark surface.
 *
 * Sonner takes light or dark from a theme provider, and this app has none, so
 * it fell back to the system setting: on a light-mode Windows a toast came up
 * light inside a dark app, its description dark grey on the panel (1.6:1).
 * The theme is pinned to dark, and the panel is a menu's or a dialog's:
 * chrome-strong, the strong hairline, the window radius, the strong lift.
 * Colour goes only on the icon, to say how it went. The rest is in index.css
 * under `.k-toaster`.
 */

import type { CSSProperties } from "react"
import { Toaster as Sonner, type ToasterProps } from "sonner"
import { CircleCheckIcon, InfoIcon, TriangleAlertIcon, OctagonXIcon, Loader2Icon } from "lucide-react"

const SURFACE = {
  "--normal-bg": "var(--keel-chrome-strong)",
  "--normal-text": "var(--keel-text)",
  "--normal-border": "var(--keel-line-strong)",
  "--border-radius": "var(--keel-r-window)",
} as CSSProperties

const Toaster = ({ ...props }: ToasterProps) => {
  return (
    <Sonner
      theme="dark"
      className="toaster group k-toaster"
      icons={{
        success: (
          <CircleCheckIcon className="size-4" />
        ),
        info: (
          <InfoIcon className="size-4" />
        ),
        warning: (
          <TriangleAlertIcon className="size-4" />
        ),
        error: (
          <OctagonXIcon className="size-4" />
        ),
        loading: (
          <Loader2Icon className="size-4 animate-spin" />
        ),
      }}
      style={SURFACE}
      {...props}
    />
  )
}

export { Toaster }
