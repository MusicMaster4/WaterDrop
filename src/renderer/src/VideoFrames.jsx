import { useEffect, useRef, useState } from "react";
import { FileVideo } from "lucide-react";

export function VideoFrames({ url }) {
  const canvas = useRef(null);
  const [loaded, setLoaded] = useState(false);
  useEffect(() => {
    const target = canvas.current;
    const ctx = target.getContext("2d");
    const sheet = new Image();
    const motion = window.matchMedia("(prefers-reduced-motion: reduce)");
    let frame = 0, timer, visible = false, ready = false;
    function draw() {
      ctx.drawImage(sheet, (frame % 6) * 256, Math.floor(frame / 6) * 160, 256, 160, 0, 0, 256, 160);
      frame = (frame + 1) % 30;
    }
    function update() {
      clearInterval(timer);
      if (!visible || document.hidden) return;
      if (!sheet.src) sheet.src = url;
      if (ready && !motion.matches) timer = setInterval(draw, 250);
    }
    sheet.onload = () => { ready = true; draw(); setLoaded(true); update(); };
    const observer = new IntersectionObserver(([entry]) => { visible = entry.isIntersecting; update(); });
    observer.observe(target);
    document.addEventListener("visibilitychange", update);
    motion.addEventListener("change", update);
    return () => {
      sheet.onload = null;
      observer.disconnect();
      clearInterval(timer);
      motion.removeEventListener("change", update);
      document.removeEventListener("visibilitychange", update);
    };
  }, [url]);
  return <>
    <canvas className="file-preview-video" width="256" height="160" ref={canvas} aria-hidden="true" />
    {!loaded && <FileVideo size={28} style={{ position: "absolute" }} />}
  </>;
}
