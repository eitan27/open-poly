import { Fragment, type ReactNode } from "react";
import { boldRuns, type WhatsNewIcon, type WhatsNewItem } from "../whatsNew";
import { AgentIcon } from "./AgentDialog";

const ICONS: Record<string, () => ReactNode> = { agent: AgentIcon };

/** `text`, with the icon after its phrase if that's in it. */
function withIcon(text: string, icon?: WhatsNewIcon): ReactNode {
  const Icon = icon && ICONS[icon.name];
  const at = Icon ? text.indexOf(icon.after) : -1;
  if (!Icon || at < 0) return text;
  const end = at + icon.after.length;
  return (
    <>
      {text.slice(0, end)}{" "}
      <span className="whats-new-icon">
        <Icon />
      </span>
      {text.slice(end)}
    </>
  );
}

/** A banner's "what's new" text (see src/whatsNew.ts): a small "NEW IN OPEN
 *  POLY" label on its own line, so its weight can't run into a bold phrase at
 *  the start of the first item, then every item, a line each. Used by the
 *  update banner and the since-your-last-visit one. A try line in the update
 *  banner (`refresh`) starts with a "Refresh the page" link, as its key or
 *  tool isn't in this tab's build yet. */
export function WhatsNewLine({ items }: { items: WhatsNewItem[] }) {
  return (
    <span className="whats-new">
      <span className="whats-new-label">New in Open Poly</span>
      {items.map((item, i) => (
        <span key={i} className="whats-new-item">
          {item.refresh && (
            <>
              <button className="banner-link whats-new-refresh" onClick={() => location.reload()}>
                Refresh the page
              </button>{" "}
              and{" "}
            </>
          )}
          {boldRuns(item.text, item.bold).map((r, j) => (
            <Fragment key={j}>{r.bold ? <strong>{r.text}</strong> : withIcon(r.text, item.icon)}</Fragment>
          ))}
        </span>
      ))}
    </span>
  );
}
