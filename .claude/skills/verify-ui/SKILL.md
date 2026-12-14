---

name: verify-ui
description: Visually and functionally verify Webclip Viewer UI across Dark/Light themes, Wide/Medium/Narrow viewports, keyboard navigation, and both Vite preview and standalone Single-HTML file:// output.
---

# UI Verification Workflow

1. **Build Both Targets**:

   ```sh
   pnpm build
   pnpm build:singlehtml
   pnpm check:singlehtml
   ```
2. **Run Automated Playwright E2E Suite**:

   ```sh
   pnpm test:e2e
   ```

   Confirm every assertion passes on BOTH the Vite preview server AND `file://<repo>/dist-singlehtml/mm-webclipviewer.html`.
3. **Check Non-Negotiable Visual & A11y Contracts**:
   - Zero console errors and zero failed network requests (Single-HTML must make 0 external requests).
   - Dark (`#161616` base / `#222222` raised) and Light (`#F8F8F8` base / `#EBEBEB` raised) render with clean contrast and pure achromatic chrome.
   - Zero horizontal overflow (`scrollWidth <= clientWidth`) at `1440×900`, `1024×768`, and `390×844`.
   - Active/Selected states remain visually distinct when hovered (`Active > Hover > Default`).
   - All interactive controls are `>= 24×24px` on desktop and `>= 44×44px` under coarse pointer.
4. **Report Evidence**: Output the exact commands run, pass counts, and any screenshot paths inspected.
