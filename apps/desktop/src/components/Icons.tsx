// Coalesce brand mark ("Convergence") and consistent 16px stroke navigation icons.

export function CoalesceMark({ size = 24 }: { size?: number }) {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 24 24"
      width={size}
      height={size}
      fill="none"
      aria-hidden="true"
      focusable="false"
      style={{ flexShrink: 0 }}
    >
      <path
        d="M19 6 14 3H9L3 9v6l6 6h5l5-3"
        stroke="#C4A7FF"
        strokeWidth="2.2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path
        d="m8 8 4 4-4 4"
        stroke="#9366FF"
        strokeWidth="2.2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path d="m16 8 4 4-4 4-4-4Z" fill="#A17AFF" />
    </svg>
  );
}

const navPaths = {
  overview: (
    <>
      <rect x="2" y="2" width="5" height="5" rx="1" />
      <rect x="9" y="2" width="5" height="5" rx="1" />
      <rect x="2" y="9" width="5" height="5" rx="1" />
      <rect x="9" y="9" width="5" height="5" rx="1" />
    </>
  ),
  agent: (
    <>
      <path d="M8 1.5V4M5.5 8v1M10.5 8v1" />
      <rect x="2" y="4" width="12" height="9.5" rx="2.5" />
      <path d="M6.5 11.5h3" />
    </>
  ),
  tasks: <path d="m2 4 1.5 1.5L6 2.5M8.5 4H14M2 9l1.5 1.5L6 7.5M8.5 9H14M8.5 13H14" />,
  knowledge: (
    <path d="M8 4C6 2.5 4 2.5 1.5 3v10C4 12.5 6 12.5 8 14c2-1.5 4-1.5 6.5-1V3C12 2.5 10 2.5 8 4Zm0 0v10" />
  ),
  files: (
    <path d="M1.5 4a1 1 0 0 1 1-1H6l1.5 2h6a1 1 0 0 1 1 1v6a1 1 0 0 1-1 1h-11a1 1 0 0 1-1-1ZM2 7h12" />
  ),
  console: (
    <>
      <rect x="1.5" y="2.5" width="13" height="11" rx="2" />
      <path d="m4 6 2.5 2L4 10M8.5 10H12" />
    </>
  ),
  activity: <path d="M1.5 8h3l2-5 3 10 2-5h3" />,
  connections: <path d="M5 2v3M11 2v3M3 5h10v2a5 5 0 0 1-10 0ZM8 12v2.5" />,
} as const;

export type NavIconName = keyof typeof navPaths;

export function NavIcon({ name, size = 16 }: { name: NavIconName; size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
      style={{ flexShrink: 0 }}
    >
      {navPaths[name]}
    </svg>
  );
}

export function StatusDot({
  tone,
}: {
  tone: "success" | "warning" | "danger" | "info" | "offline" | "violet";
}) {
  const colorMap: Record<typeof tone, string> = {
    success: "var(--success)",
    warning: "var(--warning)",
    danger: "var(--danger)",
    info: "var(--info)",
    offline: "var(--offline)",
    violet: "var(--accent)",
  };
  return (
    <span
      aria-hidden="true"
      style={{
        display: "inline-block",
        width: 7,
        height: 7,
        borderRadius: "999px",
        backgroundColor: colorMap[tone],
        flexShrink: 0,
      }}
    />
  );
}
