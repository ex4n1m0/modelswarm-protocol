"use client";

// What /remote draws once it is signed in: the room's chat and, per computer
// of the account, the person's chat and Arzak's — the counterpart of the
// desktop app's three panes (apps/desktop src/components
// HumanRoomConversation, PrivateChat, AgentChat). A thin layer: the node
// (lib/browser/node.ts) decides everything, and lib/browser/draw.ts
// (`panesFor`) says WHICH panes are drawn for what the person picked — titled
// what, keyed how, where Send goes, which buttons, whether the box is open.
// This draws that, and hands the person's words back.
//
// Laid out as the app's panes are: the head carries the title and its
// buttons (Clear, then Stop where there is one); the box under the log
// carries Send; what went wrong with a word is said under the box.
//
// This browser is never a row of the list on the left, and nothing here is
// local: no Remove, no Update, no Commander.

import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import type { RemoteNode, RemoteView } from "@/lib/browser/node";
import { CLEAR_TITLE, enterSends, panesFor, rail, type ChosenPane, type Selection } from "@/lib/browser/draw";
import { shown } from "@/lib/browser/view";
import s from "./remote.module.css";

export type { Selection } from "@/lib/browser/draw";

/** One pane. Its React state — the draft in the box, a refusal said under it
 *  — is its own by `key`: a draft typed for Alpha never sits in Beta's box,
 *  and never in the agent's what was meant for the person. */
function PaneView({ chosen }: { chosen: ChosenPane }) {
  const { title, label, hint, pane, note, empty, canSend, placeholder, sendLabel, send, clear, extra } = chosen;
  const [text, setText] = useState("");
  const [refusal, setRefusal] = useState<string | null>(null);
  const lines = shown(pane);
  const scroll = useRef<HTMLDivElement>(null);
  // The newest line is in view.
  useEffect(() => {
    const box = scroll.current;
    if (box) box.scrollTop = box.scrollHeight;
  }, [lines.length]);

  function submit(): void {
    if (!canSend) return;
    const result = send(text);
    if (result.ok) {
      setText("");
      setRefusal(null);
    } else {
      setRefusal(result.reason);
    }
  }
  function keyDown(event: KeyboardEvent<HTMLTextAreaElement>): void {
    // The app's rule in its panes (AgentChat, PrivateChat): Enter sends,
    // Shift+Enter makes a new line. A key that only confirms an input
    // method's choice sends nothing.
    if (!enterSends(event.key, event.shiftKey, event.nativeEvent.isComposing)) return;
    event.preventDefault();
    submit();
  }

  return (
    <section className={s.pane} aria-label={label}>
      <header className={s.head}>
        <h2 className={s.title} title={hint}>
          {title}
        </h2>
        {note && (
          <span className={s.note} role="status">
            {note}
          </span>
        )}
        <div className={s.headButtons}>
          <button type="button" className="btn ghost" onClick={clear} disabled={lines.length === 0} title={CLEAR_TITLE}>
            Clear
          </button>
          {extra && (
            <button
              type="button"
              className="btn ghost"
              disabled={extra.disabled}
              title={extra.title}
              onClick={() => {
                const result = extra.run();
                setRefusal(result.ok ? null : result.reason);
              }}
            >
              {extra.label}
            </button>
          )}
        </div>
      </header>
      <div className={s.scroll} ref={scroll}>
        {lines.length === 0 && canSend && empty && <p className={s.empty}>{empty}</p>}
        <ol className={s.lines}>
          {lines.map((line) => (
            <li key={line.id} className={`${s.line} ${line.side === "you" ? s.you : line.side === "them" ? s.them : s.notSent}`}>
              {line.side === "them" && line.name && <span className={s.who}>{line.name}</span>}
              {line.body}
            </li>
          ))}
        </ol>
      </div>
      <div className={s.composer}>
        <textarea
          className={s.box}
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={keyDown}
          placeholder={canSend ? placeholder : (note ?? "")}
          disabled={!canSend}
          rows={2}
          aria-label={title}
        />
        <div className={s.actions}>
          <button type="button" className="btn" onClick={submit} disabled={!canSend || text.trim() === ""}>
            {sendLabel}
          </button>
        </div>
        {refusal && (
          <p role="alert" className={s.refusal}>
            {refusal}
          </p>
        )}
      </div>
    </section>
  );
}

export function Chats(props: {
  view: RemoteView;
  node: RemoteNode;
  selection: Selection;
  /** The page's clock: a stop is read against it. */
  now: () => number;
  pick: (target: Selection) => void;
  signOut: () => void;
  /** The person sent, stopped, or asked the host again: a round runs now. */
  acted: () => void;
}) {
  const { view, node } = props;
  const rows = rail(view);
  // A pick the list no longer knows (the account dropped that computer) is
  // nobody's: the room's chat is shown, and the room's row is the picked one.
  const picked = rows.some((row) => row.key === props.selection) ? props.selection : "room";
  const panes = panesFor(view, node, picked, props.now(), props.acted);
  const tile = (on: boolean): string => (on ? `${s.tile} ${s.picked}` : s.tile);

  return (
    <div className={s.shell}>
      <nav className={s.rail} aria-label="Conversations">
        {rows.map((row) => (
          <button type="button" key={row.key} className={tile(picked === row.key)} onClick={() => props.pick(row.key)} title={row.title}>
            {row.online !== null && <span className={row.online ? `${s.dot} ${s.on}` : `${s.dot} ${s.off}`} aria-hidden="true" />}
            {row.name}
          </button>
        ))}
        <div className={s.spacer} />
        <a className={`btn ghost ${s.signout}`} href="/account">
          Account
        </a>
        <button type="button" className={`btn ghost ${s.signout}`} onClick={props.signOut}>
          Sign out
        </button>
      </nav>
      <section className={s.main}>
        {view.problem && (
          <p role="alert" className={s.problem}>
            {view.problem}
          </p>
        )}
        {panes.map((chosen) => (
          <PaneView key={chosen.key} chosen={chosen} />
        ))}
      </section>
    </div>
  );
}
