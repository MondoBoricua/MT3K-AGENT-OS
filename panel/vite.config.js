import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
export default defineConfig({
    plugins: [react()],
    server: {
        port: 5273,
        open: false,
        // keep the browser's Host: the server compares it with Origin to refuse writes from other sites
        proxy: { "/api": { target: "http://localhost:4288", changeOrigin: false } },
    },
});
