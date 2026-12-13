import React from 'react';

/**
 * Water that fills its parent (the parent needs `position: relative; overflow: hidden`).
 * Everything that moves is a `transform` on a promoted layer, so it keeps running on the
 * compositor even while the main thread is busy parsing a project.
 *  - `drag`: rises while an ancestor has `.dragging`, drains when it ends.
 *  - `loop`: rises on its own and eases toward the top, for work of unknown length.
 *  - `level`: stands at `fraction` (0..1) of the height and glides to each new value.
 */
export const WaterFill: React.FC<{ mode?: 'drag' | 'loop' | 'level'; fraction?: number }> = ({ mode = 'drag', fraction = 0 }) => (
  <span className={`water ${mode}`} aria-hidden="true" style={mode === 'level' ? ({ '--p': Math.min(1, Math.max(0, fraction)) } as React.CSSProperties) : undefined}>
    <span className="level">
      <svg className="wave back" viewBox="0 0 200 10" preserveAspectRatio="none"><path d="M0 5 Q25 0 50 5 T100 5 T150 5 T200 5 V10 H0Z" /></svg>
      <svg className="wave front" viewBox="0 0 200 10" preserveAspectRatio="none"><path d="M0 5 Q25 10 50 5 T100 5 T150 5 T200 5 V10 H0Z" /></svg>
      <span className="body" />
    </span>
  </span>
);
