import { useId } from "react";

// The paths use a 64-unit square, with space for the beveled edge of the tile.
const marks = {
  runtime: "M17 17H47V47H17ZM26 26H38V38H26ZM25 8V17M39 8V17M25 47V56M39 47V56M8 25H17M8 39H17M47 25H56M47 39H56",
  linux: "M7 12H57V45H7ZM32 45V53M20 54H44M17 22L24 29L17 36M31 36H42",
  shield: "M32 5Q43 13 54 14V30Q54 48 32 59Q10 48 10 30V14Q21 13 32 5ZM21 31L29 39L44 24",
  gauge: "M10 47A26 26 0 1 1 54 47M32 15v4M16 22l3 3M10 37h4M50 37h4M32 37l15-16M36 37a4 4 0 1 1-8 0a4 4 0 1 1 8 0",
  proof: "M42 54H16V9H38L49 20V34M38 10V21H48M24 27h8M24 35h4M34 42l7 7 14-16",
  key: "M25 29A16 16 0 1 1 35 39L30 44H24V50H18V56H8V46ZM47 20a3 3 0 1 0-6 0a3 3 0 1 0 6 0",
  scope: "M9 23V11H22M42 11H55V23M55 41V53H42M22 53H9V41M46 32a14 14 0 1 1-28 0a14 14 0 1 1 28 0M32 31v2",
  tiers: "M6 22L32 9L58 22L32 35ZM7 33L32 46L57 33M7 44L32 57L57 44",
  branch: "M17 20V44M17 44Q17 32 32 32T47 20M23 14a6 6 0 1 1-12 0a6 6 0 1 1 12 0M23 50a6 6 0 1 1-12 0a6 6 0 1 1 12 0M53 14a6 6 0 1 1-12 0a6 6 0 1 1 12 0",
  repeat: "M9 29Q12 15 26 15H53L45 7M53 15L45 23M55 35Q52 49 38 49H11L19 57M11 49L19 41",
  folder: "M8 49V14H26L32 21H54V29M8 49L15 29H59L52 50H9",
  code: "M20 19L7 32L20 45M44 19L57 32L44 45M38 10L26 54",
  watch: "M5 32Q32-6 59 32Q32 70 5 32ZM41 32a9 9 0 1 1-18 0a9 9 0 1 1 18 0",
  memory: "M14 8H50V56H14ZM24 9V55M34 21H41M34 30H41",
  verified: "M56 32a24 24 0 1 1-48 0a24 24 0 1 1 48 0M20 32L29 41L45 23",
  extension: "M10 16H24a8 8 0 1 1 16 0H51V28a8 8 0 1 1 0 16V55H37a8 8 0 1 0-16 0H10Z",
  terminal: "M11 14L29 32L11 50M34 49H54",
  update: "M32 7V40M18 27L32 41L46 27M10 42V54H54V42",
  access: "M18 28V21a14 14 0 1 1 28 0V28M11 28H53V55H11ZM32 39V45",
  approvals: "M9 17L14 22L23 12M9 39L14 44L23 34M33 18H54M33 40H54",
  chat: "M9 12H55V44H26L14 54V44H9ZM21 25H43M21 33H34",
  compass: "M56 32a24 24 0 1 1-48 0a24 24 0 1 1 48 0M44 20L36 36L20 44L28 28Z",
  appearance: "M32 5Q32 32 57 32Q32 32 32 59Q32 32 7 32Q32 32 32 5ZM48 8V18M43 13H53",
  parallel: "M8 19H55L46 10M55 19L46 28M8 45H55L46 36M55 45L46 54",
  models: "M10 20L32 8L54 20V44L32 56L10 44ZM10 20L32 32L54 20M32 32V56",
};

const editions: Record<string, [keyof typeof marks, number]> = {
  "0.49.0": ["runtime", 221], "0.48.1": ["linux", 32],
  "0.48.0": ["shield", 163], "0.47.0": ["gauge", 19], "0.46.0": ["proof", 229],
  "0.45.0": ["key", 266], "0.44.0": ["scope", 195], "0.43.0": ["tiers", 224],
  "0.42.0": ["branch", 158], "0.41.0": ["repeat", 259], "0.40.1": ["folder", 32],
  "0.40.0": ["code", 212], "0.39.0": ["watch", 247], "0.38.0": ["memory", 336],
  "0.37.0": ["verified", 167], "0.36.0": ["extension", 274], "0.35.0": ["terminal", 215],
  "0.34.0": ["update", 189], "0.33.0": ["access", 35], "0.32.0": ["approvals", 165],
  "0.31.0": ["chat", 246], "0.30.0": ["compass", 210], "0.29.0": ["appearance", 310],
  "0.28.11": ["parallel", 24], "0.28.10": ["models", 225],
};

export function ReleaseArt({ version }: { version: string }) {
  const id = useId();
  const paint = (name: string) => `url(#${id}-${name})`;
  const [mark, hue] = editions[version] ?? ["appearance", 235];
  const tint = (light: number, shift = 0, saturation = 78) => `hsl(${hue + shift}, ${saturation}%, ${light}%)`;
  const privacy = mark === "shield";
  return (
    <svg aria-hidden="true" className="block size-full" viewBox="0 0 480 154" preserveAspectRatio="xMidYMid slice">
      <defs>
        <linearGradient id={`${id}-sky`} x2="1" y2="0.45">
          <stop stopColor={tint(88, 17)} />
          <stop offset=".5" stopColor={tint(96, -15)} />
          <stop offset="1" stopColor={tint(84, -17)} />
        </linearGradient>
        <linearGradient id={`${id}-face`} x1=".2" x2=".75" y2="1">
          <stop stopColor={tint(61, -12)} />
          <stop offset=".48" stopColor={tint(43)} />
          <stop offset="1" stopColor={tint(27, 21)} />
        </linearGradient>
        <linearGradient id={`${id}-glass`} x2="1" y2="1">
          <stop stopColor="white" />
          <stop offset="1" stopColor={tint(82, 15, 49)} />
        </linearGradient>
        <radialGradient id={`${id}-pearl`} cx=".35" cy=".2" r=".85">
          <stop stopColor="white" />
          <stop offset=".74" stopColor={tint(97, 12, 30)} />
          <stop offset="1" stopColor={tint(77, 19, 34)} />
        </radialGradient>
        <pattern id={`${id}-grid`} width="12" height="12" patternUnits="userSpaceOnUse">
          <circle cx="6" cy="6" r=".8" fill={tint(26)} opacity=".19" />
        </pattern>
        <filter id={`${id}-lift`} x="-60%" y="-60%" width="220%" height="240%">
          <feDropShadow dx="1" dy="7" stdDeviation="7" floodColor={tint(18, 18)} floodOpacity=".3" />
        </filter>
      </defs>
      <path fill={paint("sky")} d="M0 0H480V154H0Z" />
      <path fill={paint("grid")} d="M0 0H480V154H0Z" />
      <g fill="none" stroke={tint(42, 8)} strokeWidth=".85" opacity=".32">
        {Array.from({ length: 15 }, (_, i) => (
          <path key={i} d={`M-10 ${40 + i * 9} C112 ${-52 + i * 14} 143 ${153 - i * 5} 240 77 S380 ${i * 16 - 60} 490 ${i * 9 + 5}`} />
        ))}
      </g>
      <g stroke="white" strokeWidth="1.5" fill={tint(48)}>
        <circle cx="109" cy="56" r="4" />
        <circle cx="374" cy="90" r="4" />
        <path d="M145 110h12m-6-6v12M337 34h10m-5-5v10" stroke={tint(37)} />
      </g>
      <g transform={privacy ? "translate(212 73)" : "translate(240 76)"} filter={paint("lift")}>
        <rect x="-43" y="-47" width="96" height="96" rx="24" transform="rotate(17)" fill={paint("glass")} stroke="white" />
        <rect x="-49" y="-47" width="96" height="96" rx="24" transform="rotate(2)" fill={tint(66)} stroke="white" />
        <g transform="rotate(-12) translate(-8 -2)">
          <rect x="-48" y="-44" width="96" height="96" rx="24" fill={tint(24, 14)} />
          <rect x="-48" y="-48" width="96" height="96" rx="24" fill={paint("face")} stroke="white" strokeOpacity=".85" />
          <rect x="-44" y="-44" width="88" height="88" rx="21" fill="none" stroke="white" strokeOpacity=".33" />
          <path transform="translate(-32 -32)" d={marks[mark]} fill="none" stroke="white" strokeWidth="4.4" strokeLinecap="round" strokeLinejoin="round" />
        </g>
      </g>
      {privacy && (
        <g transform="translate(283 92) rotate(9)" filter={paint("lift")}>
          <rect x="-50" y="-24" width="100" height="56" rx="28" fill={tint(62, 18, 30)} />
          <rect x="-50" y="-28" width="100" height="56" rx="28" fill={paint("glass")} stroke="white" strokeWidth="2" />
          <rect x="-44" y="-22" width="88" height="44" rx="22" fill={tint(24, 15)} />
          <rect x="-43" y="-19" width="86" height="41" rx="20.5" fill={paint("face")} />
          <circle cx="21" cy="2" r="20" fill={tint(21, 14)} />
          <circle cx="21" cy="-1" r="19" fill={paint("pearl")} stroke="white" />
        </g>
      )}
    </svg>
  );
}
