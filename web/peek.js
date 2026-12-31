// Peek, the HostCall mascot. Add <div data-peek="idle"></div> to show it.
// States: idle, thinking, working, waiting, blocked, done, sleeping.
import { createAgent, defineAgents } from "./agent-rig.js";

defineAgents({
  peek: { face: [0.609, 0.547], dx: 0.098, w: 0.125, h: 0.214, bottom: 0.922, eyeStyle: "smiley" },
});

export const showPeek = (host, state) => {
  const peek = createAgent(host, "peek", "/peek-body.svg", { size: 96 });
  peek.setState(state);
  return peek;
};

for (const host of document.querySelectorAll("[data-peek]")) showPeek(host, host.dataset.peek);
