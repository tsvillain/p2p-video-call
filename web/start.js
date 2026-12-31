import { hostKey, hostAction } from "./host-key.js";
import { showPeek } from "./peek.js";

const button = document.querySelector("#create");
const status = document.querySelector("#status");
const peek = showPeek(document.querySelector("#peek"), "idle");

if (!hostKey) {
  document.querySelector("h1").textContent = "Only the host can start a call";
  document.querySelector("#intro").textContent =
    "If that is you, restart HostCall and use the tab it opens. To join a call, open the link the host sent you.";
  button.hidden = true;
}

button.addEventListener("click", async () => {
  button.disabled = true;
  peek.setState("working");
  status.classList.remove("error");
  status.textContent = "Creating your link. This can take a few seconds.";
  try {
    const res = await hostAction("create");
    if (!res.ok) throw new Error((await res.text()).trim());
    const { id } = await res.json();
    location.assign(`/m/${id}`);
  } catch (err) {
    status.textContent = err instanceof TypeError
      ? "HostCall is not running. Start it again and use the tab it opens."
      : `Could not create the meeting: ${err.message}`;
    status.classList.add("error");
    button.disabled = false;
    peek.setState("blocked");
  }
});
