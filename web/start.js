import { hostKey, hostAction } from "./host-key.js";

const button = document.querySelector("#create");
const status = document.querySelector("#status");

if (!hostKey) {
  document.querySelector("#intro").textContent =
    "Only the host can start a call. If that is you, restart p2pcall and use the tab it opens.";
  button.hidden = true;
}

button.addEventListener("click", async () => {
  button.disabled = true;
  status.textContent = "Creating your link. This can take a few seconds.";
  try {
    const res = await hostAction("create");
    if (!res.ok) throw new Error((await res.text()).trim());
    const { id } = await res.json();
    location.assign(`/m/${id}`);
  } catch (err) {
    status.textContent = err instanceof TypeError
      ? "p2pcall is not running. Start it again and use the tab it opens."
      : `Could not create the meeting: ${err.message}`;
    button.disabled = false;
  }
});
