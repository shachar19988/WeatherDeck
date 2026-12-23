/**
 * The header picture: the sky and the sea the numbers below it describe.
 *
 * Nothing in it is decoration. The sun or moon sits where the hour puts it, the
 * cloud and rain are the current readings, and the swell is drawn to the
 * current wave height. Where there is no marine forecast there is no sea either
 * — the shoreline is replaced by plain hills, because drawing water for an
 * inland town would be inventing it.
 */
type Phase = 'day' | 'dusk' | 'night';
const SKY: Record<Phase, { clear: string[]; grey: string[] }> = {
  day: { clear: ['#0f4f7d', '#1f7096', '#5fa3ad'], grey: ['#2b4656', '#3f5d6b', '#6c8790'] },
  dusk: { clear: ['#1c2f57', '#6a4467', '#d9805a'], grey: ['#27354a', '#4d4a5c', '#8d6d6a'] },
  night: { clear: ['#071226', '#0e2440', '#1d4056'], grey: ['#0b1620', '#16242f', '#263843'] },
};

/** Even swells across the card; a taller sea is a taller curve, up to 2 m. */
function swell(base: number, height: number, length: number, shift: number) {
  let path = `M${-length + shift},${base}`;
  for (let x = -length + shift; x < 400 + length; x += length) {
    path += ` q${length / 4},${-height} ${length / 2},0 t${length / 2},0`;
  }
  return `${path} V240 H${-length} Z`;
}

export function Scene({ phase, sun, cloud, rain, wave }: {
  phase: Phase;
  /** 0 at sunrise, 1 at sunset; the moon uses the same track through the night. */
  sun: number | null;
  cloud: number | null;
  rain: number | null;
  wave: number | null;
}) {
  const cover = (cloud ?? 0) / 100;
  const sky = SKY[phase];
  const id = `sky-${phase}`;
  const x = 205 + (sun ?? 0.5) * 150;
  const y = 92 - Math.sin((sun ?? 0.5) * Math.PI) * 52;
  const height = 3 + Math.min(2, wave ?? 0) * 13;
  const disc = phase === 'night' ? '#dfe9f2' : phase === 'dusk' ? '#ffd9a0' : '#fff0c2';
  // Sky and sea stretch to any width. The sun, cloud and rain keep their shape
  // on the right, so a wide screen does not crop them out of the picture.
  return (
    <div className="scene" aria-hidden="true">
    <svg viewBox="0 0 390 240" preserveAspectRatio="none" focusable="false">
      <defs>
        <linearGradient id={id} x1="0" y1="0" x2="0.35" y2="1">
          {sky.clear.map((stop, index) => <stop key={stop} offset={index * 0.42} stopColor={stop} />)}
        </linearGradient>
        <linearGradient id={`${id}-grey`} x1="0" y1="0" x2="0.35" y2="1">
          {sky.grey.map((stop, index) => <stop key={stop} offset={index * 0.42} stopColor={stop} />)}
        </linearGradient>
      </defs>
      <rect width="390" height="240" fill={`url(#${id})`} />
      <rect width="390" height="240" fill={`url(#${id}-grey)`} opacity={Math.max(0, cover - 0.3) * 1.4} />
    </svg>
    <svg className="scene-sky" viewBox="0 0 390 240" preserveAspectRatio="xMidYMax slice" focusable="false">
      <defs>
        <radialGradient id="glow">
          <stop offset="0" stopColor={disc} stopOpacity="0.55" />
          <stop offset="1" stopColor={disc} stopOpacity="0" />
        </radialGradient>
      </defs>
      <g opacity={1 - cover * 0.75}>
        <circle cx={x} cy={y} r="74" fill="url(#glow)" />
        <circle cx={x} cy={y} r={phase === 'night' ? 15 : 21} fill={disc} />
      </g>
      {cover > 0.15 && (
        <g fill={phase === 'night' ? '#4b6474' : '#eaf2f4'} opacity={0.14 + cover * 0.3}>
          <path d="M214 118h104a21 21 0 0 0 2-42 32 32 0 0 0-61-8 25 25 0 0 0-39 17 17 17 0 0 0-6 33Z" />
          {cover > 0.5 && <path d="M300 78h92a18 18 0 0 0 1-36 27 27 0 0 0-52-6 21 21 0 0 0-34 14 15 15 0 0 0-7 28Z" />}
        </g>
      )}
      {rain !== null && rain > 0 && (
        <g stroke="#d6ecf5" strokeWidth="1.6" strokeLinecap="round" opacity="0.6">
          {Array.from({ length: rain > 2 ? 26 : 13 }, (_, drop) => (
            <path key={drop} d={`M${190 + ((drop * 47) % 200)},${60 + ((drop * 29) % 78)} l-4,12`} />
          ))}
        </g>
      )}
    </svg>
    <svg viewBox="0 0 390 240" preserveAspectRatio="none" focusable="false">
      {wave === null
        ? <>
          <path d="M0 176 C70 138 130 150 190 164 S320 132 390 158 V240 H0Z" fill="#1c4a4b" opacity="0.8" />
          <path d="M0 196 C90 170 150 186 230 188 S340 172 390 182 V240 H0Z" fill="#0f2f35" />
        </>
        : <>
          <path d={swell(134, height * 0.7, 150, 40)} fill="#2a7f8c" opacity="0.75" />
          <path d={swell(150, height, 190, 0)} fill="#175f70" opacity="0.92" />
          <path d={swell(174, height * 0.8, 230, 80)} fill="#0c3a49" />
        </>}
    </svg>
    </div>
  );
}

/**
 * Which way the wind is going, with where it comes from left legible: the arrow
 * flies across the dial from its source, and the source letter sits on the rim.
 */
export function WindDial({ from }: { from: number | null }) {
  return (
    <svg className="wind-dial" viewBox="0 0 48 48" aria-hidden="true" focusable="false">
      <circle cx="24" cy="24" r="22" fill="#04161e" fillOpacity="0.5" stroke="#ffffff" strokeOpacity="0.28" />
      {[0, 90, 180, 270].map(at => (
        <path key={at} d="M24 3.5v4" stroke="#ffffff" strokeOpacity={at === 0 ? 1 : 0.4} strokeWidth="1.8" transform={`rotate(${at} 24 24)`} />
      ))}
      {from !== null && (
        <g transform={`rotate(${from + 180} 24 24)`}>
          <path d="M24 10 31 33 24 28.5 17 33Z" fill="#5cf0c4" />
        </g>
      )}
    </svg>
  );
}
