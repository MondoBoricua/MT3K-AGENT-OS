import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import "./index.css";
import "./styles/hud.css";
import "./styles/glass.css";
import "./styles/themes.css";
import { applyGlassMode, getGlassMode, installGlassPointer } from "./lib/glass";

applyGlassMode(getGlassMode());
installGlassPointer();

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
