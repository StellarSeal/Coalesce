import { memo, useState } from "react";
import type { ChatSession } from "@coalesce/shared";

export type TileSide = "left" | "right";
export interface TileState {
  sessionId: string;
  side: TileSide;
}

interface SessionTabsProps {
  sessions: ChatSession[];
  activeSession: ChatSession | null;
  tile: TileState | null;
  onSelect: (session: ChatSession) => void;
  onTile: (sessionId: string, side: TileSide) => void;
  onUntile: () => void;
}

/**
 * Session tab strip. Drag a tab onto the left/right half of the active tab to
 * tile the two side-by-side; word-wrap re-flows via CSS (min-width: 0 panes).
 */
export const SessionTabs = memo(function SessionTabs({
  sessions,
  activeSession,
  tile,
  onSelect,
  onTile,
  onUntile,
}: SessionTabsProps) {
  const [dragId, setDragId] = useState<string | null>(null);
  const [overSide, setOverSide] = useState<TileSide | null>(null);

  if (!activeSession || sessions.length < 2) return null;

  const dropSideFor = (e: React.DragEvent<HTMLDivElement>): TileSide => {
    const rect = e.currentTarget.getBoundingClientRect();
    return e.clientX < rect.left + rect.width / 2 ? "left" : "right";
  };

  return (
    <div className="tab-bar">
      {sessions.map((s) => {
        const isActive = s.id === activeSession.id;
        const isTiled = tile?.sessionId === s.id;
        const droppable = isActive && dragId !== null && dragId !== s.id;
        return (
          <div
            key={s.id}
            className={`tab${isActive ? " active" : ""}${isTiled ? " tiled" : ""}${
              dragId === s.id ? " dragging" : ""
            }`}
            draggable
            title="Drag onto the left/right edge of the active tab to tile side-by-side"
            onClick={() => onSelect(s)}
            onDragStart={(e) => {
              setDragId(s.id);
              e.dataTransfer.effectAllowed = "copy";
              e.dataTransfer.setData("text/plain", s.id);
            }}
            onDragEnd={() => {
              setDragId(null);
              setOverSide(null);
            }}
            onDragOver={
              droppable
                ? (e) => {
                    e.preventDefault();
                    setOverSide(dropSideFor(e));
                  }
                : undefined
            }
            onDragLeave={isActive ? () => setOverSide(null) : undefined}
            onDrop={
              droppable
                ? (e) => {
                    e.preventDefault();
                    const side = dropSideFor(e);
                    setDragId(null);
                    setOverSide(null);
                    onTile(dragId!, side);
                  }
                : undefined
            }
          >
            <span className="tab-label">{s.title}</span>
            {isTiled && (
              <button
                className="tab-close"
                title="Close tiled view"
                onClick={(e) => {
                  e.stopPropagation();
                  onUntile();
                }}
              >
                ×
              </button>
            )}
            {droppable && overSide && <div className={`tab-dropzone ${overSide}`} />}
          </div>
        );
      })}
    </div>
  );
});
