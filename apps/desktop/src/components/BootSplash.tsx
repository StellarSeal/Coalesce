import { useEffect } from "react";

/** Quick boot animation. Plays on every startup (~1.6s), then unmounts. */
export function BootSplash({ onDone }: { onDone: () => void }) {
  useEffect(() => {
    const t = setTimeout(onDone, 1600);
    return () => clearTimeout(t);
  }, [onDone]);

  const lines = [
    "daemon core online",
    "credential vault sealed",
    "pterodactyl bridge ready",
    "interface materialized",
  ];

  return (
    <div className="boot-splash">
      <div className="boot-logo">COALESCE</div>
      <div className="boot-sub">server operations, unified</div>
      <div className="boot-lines">
        {lines.map((l, i) => (
          <div key={l} className="boot-line" style={{ animationDelay: `${0.25 + i * 0.22}s` }}>
            &gt; {l}
          </div>
        ))}
      </div>
      <div className="boot-bar">
        <div className="boot-bar-fill" />
      </div>
    </div>
  );
}
