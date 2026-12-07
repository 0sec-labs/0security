import type { ReactNode } from "react";

export const CARD_CLASS = "rounded-[var(--radius-card,8px)] border-[0.5px] border-border-1 bg-card";

/** Title, one muted helper line, optional right-side actions, then the section body. */
export function FormSection({ title, description, actions, id, children, ...props }: { title: string; description?: string; actions?: ReactNode; id?: string; children: ReactNode; "data-workflow-section"?: string }) {
  return <section id={id} aria-label={title} className="scroll-mt-16 space-y-3" {...props}>
    <div className="flex min-h-7 items-center justify-between gap-3"><div className="min-w-0"><h2 className="text-sm font-medium">{title}</h2>{description && <p className="text-xs text-muted-foreground">{description}</p>}</div>{actions}</div>
    {children}
  </section>;
}
