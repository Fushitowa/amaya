import { useEffect, useRef } from "react";

/*
  Waste page, right column: a pink ribbon lanyard with three sticky notes.
  Grab the ribbon or a note, drag, and let go: the whole lanyard swings like a pendulum
  from the clasp and every note flutters a little behind it (each note has its own damped spring).
  Styles: WasteMobileNotebook.css, prefix wl-.
*/

const MAX_DRAG = 0.42;          // about 24 degrees, so the ribbon stays inside the column
const MAX_NOTE = 0.6;           // about 34 degrees of extra note swing
const GRAVITY = 9;              // pendulum stiffness; period is about 2 seconds
const AIR = 0.55;               // pendulum damping
const NOTE_SPRING = [15, 19, 17];
const NOTE_DAMP = [1.1, 1.3, 1.2];

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

function WasteLanyard({ entries, lostTotal, topName, topEvents, takenBack, compact = false }) {
  const swingRef = useRef(null);
  const claspRef = useRef(null);
  const noteRefs = useRef([]);

  useEffect(() => {
    const swing = swingRef.current;
    const clasp = claspRef.current;
    if (!swing || !clasp) return undefined;

    // State: theta is the whole lanyard (CSS clockwise angle, radians); phi[i] is note i relative to it.
    const s = { theta: 0, omega: 0, phi: [0, 0, 0], phiDot: [0, 0, 0], dragging: false, target: 0, grabOffset: 0, raf: 0, last: 0 };

    const pivot = () => {
      const r = clasp.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + 17 };
    };
    const pointerAngle = (e) => {
      const p = pivot();
      return -Math.atan2(e.clientX - p.x, Math.max(e.clientY - p.y, 24));
    };

    const paint = () => {
      swing.style.transform = `rotate(${s.theta}rad)`;
      noteRefs.current.forEach((el, i) => { if (el) el.style.setProperty("--wl-sway", `${s.phi[i]}rad`); });
    };

    const step = (now) => {
      const dt = Math.min((now - s.last) / 1000, 1 / 30);
      s.last = now;
      const sub = 4;
      const h = dt / sub;
      for (let n = 0; n < sub; n += 1) {
        let acc;
        if (s.dragging) {
          // the ribbon follows the pointer through a soft spring, so it never jumps
          acc = 130 * (s.target - s.theta) - 17 * s.omega;
        } else {
          acc = -GRAVITY * Math.sin(s.theta) - AIR * s.omega;
        }
        s.omega += acc * h;
        s.theta = clamp(s.theta + s.omega * h, -0.7, 0.7);
        for (let i = 0; i < 3; i += 1) {
          // a note lags behind the ribbon's acceleration, then springs back to hanging straight
          const a = -NOTE_SPRING[i] * s.phi[i] - NOTE_DAMP[i] * s.phiDot[i] - 0.85 * acc;
          s.phiDot[i] += a * h;
          s.phi[i] = clamp(s.phi[i] + s.phiDot[i] * h, -MAX_NOTE, MAX_NOTE);
        }
      }
      paint();
      const energy = Math.abs(s.theta) + Math.abs(s.omega) + s.phi.reduce((t, v, i) => t + Math.abs(v) + Math.abs(s.phiDot[i]), 0);
      if (s.dragging || energy > 0.004) {
        s.raf = requestAnimationFrame(step);
      } else {
        s.theta = 0; s.omega = 0; s.phi = [0, 0, 0]; s.phiDot = [0, 0, 0];
        paint();
        s.raf = 0;
      }
    };

    const wake = () => {
      if (s.raf) return;
      s.last = performance.now();
      s.raf = requestAnimationFrame(step);
    };

    const onDown = (e) => {
      if (e.button !== undefined && e.button !== 0) return;
      e.preventDefault();
      swing.setPointerCapture?.(e.pointerId);
      s.dragging = true;
      s.grabOffset = s.theta - pointerAngle(e);
      s.target = s.theta;
      swing.classList.add("is-grabbed");
      wake();
    };
    const onMove = (e) => {
      if (!s.dragging) return;
      s.target = clamp(pointerAngle(e) + s.grabOffset, -MAX_DRAG, MAX_DRAG);
    };
    const onUp = (e) => {
      if (!s.dragging) return;
      s.dragging = false;
      swing.releasePointerCapture?.(e.pointerId);
      swing.classList.remove("is-grabbed");
      wake();
    };

    swing.addEventListener("pointerdown", onDown);
    swing.addEventListener("pointermove", onMove);
    swing.addEventListener("pointerup", onUp);
    swing.addEventListener("pointercancel", onUp);
    return () => {
      swing.removeEventListener("pointerdown", onDown);
      swing.removeEventListener("pointermove", onMove);
      swing.removeEventListener("pointerup", onUp);
      swing.removeEventListener("pointercancel", onUp);
      if (s.raf) cancelAnimationFrame(s.raf);
    };
  }, []);

  const setNote = (i) => (el) => { noteRefs.current[i] = el; };

  // Phones: a short ribbon with three mini notes, completely still (no dragging, no physics).
  if (compact) {
    return (
      <div className="wlc">
        <span className="wlc-ribbon" aria-hidden="true" />
        <dl className="wlc-row">
          <div className="wlc-note wl-butter">
            <span className="wl-ring" aria-hidden="true" />
            <div className="wlc-paper">
              <dt>Entries written</dt>
              <dd>{entries.toLocaleString()}</dd>
              <small>₱{lostTotal.toFixed(2)} lost</small>
            </div>
          </div>
          <div className="wlc-note wl-peach">
            <span className="wl-ring" aria-hidden="true" />
            <div className="wlc-paper">
              <dt>Wasted most</dt>
              <dd className="wl-text">{topName || "nothing yet"}</dd>
              {topName && topEvents > 1 && <small>{topEvents} times</small>}
            </div>
          </div>
          <div className="wlc-note wl-sage">
            <span className="wl-ring" aria-hidden="true" />
            <div className="wlc-paper">
              <dt>Taken back</dt>
              <dd>{takenBack.toLocaleString()}</dd>
              <small>undone</small>
            </div>
          </div>
        </dl>
      </div>
    );
  }

  return (
    <div className="wl">
      <svg ref={claspRef} className="wl-clasp" viewBox="0 0 36 58" aria-hidden="true">
        <rect x="6" y="2" width="24" height="30" rx="12" fill="none" stroke="#c99a3c" strokeWidth="4" />
        <rect x="11" y="28" width="14" height="9" rx="2" fill="#e8c66a" stroke="#c99a3c" strokeWidth="1.5" />
        <rect x="13" y="37" width="10" height="16" fill="#d9b152" stroke="#c99a3c" strokeWidth="1.5" />
      </svg>

      <div className="wl-swing" ref={swingRef} title="Drag me">
        <span className="wl-strap" aria-hidden="true"><i /></span>
        <dl className="wl-notes">
          <div className="wl-note wl-butter" ref={setNote(0)}>
            <span className="wl-ring" aria-hidden="true" />
            <div className="wl-paper">
              <dt>Entries written</dt>
              <dd>{entries.toLocaleString()}</dd>
              <small>₱{lostTotal.toFixed(2)} lost to waste</small>
            </div>
          </div>
          <div className="wl-note wl-peach" ref={setNote(1)}>
            <span className="wl-ring" aria-hidden="true" />
            <div className="wl-paper">
              <dt>Wasted most</dt>
              <dd className="wl-text">{topName || "nothing yet"}</dd>
              {topName && topEvents > 1 && <small>{topEvents} times</small>}
            </div>
          </div>
          <div className="wl-note wl-sage" ref={setNote(2)}>
            <span className="wl-ring" aria-hidden="true" />
            <div className="wl-paper">
              <dt>Taken back</dt>
              <dd>{takenBack.toLocaleString()}</dd>
              <small>undone entries</small>
            </div>
          </div>
        </dl>
      </div>

      {/* soft decorations: pressed daisies, twinkles and a doodled heart */}
      <svg className="wl-daisy wl-daisy-a" viewBox="0 0 60 60" aria-hidden="true">
        <path d="M30 58 C29 44 31 36 30 30" fill="none" stroke="#8fb48a" strokeWidth="2.4" strokeLinecap="round" />
        {[0, 45, 90, 135, 180, 225, 270, 315].map((a) => (
          <ellipse key={a} cx="30" cy="13" rx="4.6" ry="9" fill="#fffefb" stroke="#eebdc2" strokeWidth="1.2" transform={`rotate(${a} 30 24)`} />
        ))}
        <circle cx="30" cy="24" r="5.2" fill="#f5c85c" stroke="#e0a93d" strokeWidth="1" />
      </svg>
      <svg className="wl-daisy wl-daisy-b" viewBox="0 0 60 60" aria-hidden="true">
        <path d="M30 58 C31 46 29 38 30 30" fill="none" stroke="#8fb48a" strokeWidth="2.4" strokeLinecap="round" />
        {[0, 51, 103, 154, 206, 257, 308].map((a) => (
          <ellipse key={a} cx="30" cy="14" rx="5" ry="9" fill="#fbdde0" stroke="#e8a9b3" strokeWidth="1.2" transform={`rotate(${a} 30 24)`} />
        ))}
        <circle cx="30" cy="24" r="4.6" fill="#fff0b8" stroke="#e0a93d" strokeWidth="1" />
      </svg>
      {["a", "b", "c"].map((k) => (
        <svg key={k} className={`wl-spark wl-spark-${k}`} viewBox="0 0 24 24" aria-hidden="true">
          <path d="M12 0 C13 8 16 11 24 12 C16 13 13 16 12 24 C11 16 8 13 0 12 C8 11 11 8 12 0Z" />
        </svg>
      ))}
      <svg className="wl-heart" viewBox="0 0 24 22" aria-hidden="true">
        <path d="M12 20 C3 13 1 8 3.5 4.5 C6 1.5 10 2.5 12 6 C14 2.5 18 1.5 20.5 4.5 C23 8 21 13 12 20Z" fill="none" stroke="#c9726a" strokeWidth="1.6" strokeLinejoin="round" strokeLinecap="round" />
      </svg>
    </div>
  );
}

export default WasteLanyard;
