const root = document.documentElement;
root.classList.add("js");

// Pick the visitor's system. Phones keep the first tab.
const agent = navigator.userAgent;
const system = /Windows/.test(agent) ? "windows" : /Linux/.test(agent) && !/Android/.test(agent) ? "linux" : "mac";
for (const box of document.querySelectorAll(".install")) {
  box.querySelector(`[value="${system}"]`).checked = true;
  const button = box.querySelector(".copy");
  const label = button.querySelector("span");
  const idle = label.textContent;
  let timer;
  button.hidden = false;
  button.addEventListener("click", async () => {
    const command = [...box.querySelectorAll(".cmd")].find((c) => c.offsetParent);
    try {
      await navigator.clipboard.writeText(command.textContent);
      label.textContent = "Copied";
      box.classList.add("copied");
    } catch {
      getSelection().selectAllChildren(command); // ready for a manual copy
      label.textContent = "Press copy on your keyboard";
    }
    clearTimeout(timer);
    timer = setTimeout(() => { label.textContent = idle; box.classList.remove("copied"); }, 2000);
  });
}

// Phone menu
const toggle = document.querySelector(".toggle");
const behind = document.querySelectorAll("main, footer");
const setMenu = (open) => {
  root.classList.toggle("menu-open", open);
  toggle.setAttribute("aria-expanded", open);
  toggle.setAttribute("aria-label", open ? "Close menu" : "Open menu");
  for (const part of behind) part.inert = open;
};
toggle.addEventListener("click", () => setMenu(!root.classList.contains("menu-open")));
document.querySelector(".menu").addEventListener("click", (e) => { if (e.target.closest("a")) setMenu(false); });
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && root.classList.contains("menu-open")) { setMenu(false); toggle.focus(); }
});
matchMedia("(min-width: 721px)").addEventListener("change", () => setMenu(false));

if (!matchMedia("(prefers-reduced-motion: reduce)").matches) {
  // The tall top margin counts everything above the screen, so a jump down the page skips nothing.
  const once = (cls, line) => new IntersectionObserver((entries, seen) => {
    for (const { target, isIntersecting } of entries) {
      if (!isIntersecting) continue;
      target.classList.remove(cls);
      seen.unobserve(target);
    }
  }, { rootMargin: `99999px 0px -${line}%` });

  const sections = once("wait", 10);
  for (const el of document.querySelectorAll(".reveal")) {
    if (el.getBoundingClientRect().top < innerHeight) continue; // already on screen
    el.classList.add("wait");
    sections.observe(el);
  }

  // Each word darkens as it crosses a line two thirds of the way down the screen.
  const words = once("pale", 33);
  for (const p of document.querySelectorAll(".tagline p")) {
    p.replaceChildren(...p.textContent.trim().split(/\s+/).flatMap((text, i) => {
      const word = document.createElement("span");
      word.className = "word pale";
      word.textContent = text;
      word.style.transitionDelay = `${(i % 6) * 60}ms`; // words on one line cross together
      words.observe(word);
      return [word, " "];
    }));
  }
}
