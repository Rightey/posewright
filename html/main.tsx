// Entry for the standalone single-file build (`npm run build:html`).
// Renders only the poser: no router, sign-in, database, or server.
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { PoserApp } from "../src/poser/ui/PoserApp";
import "./standalone.css";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <PoserApp />
  </StrictMode>,
);
