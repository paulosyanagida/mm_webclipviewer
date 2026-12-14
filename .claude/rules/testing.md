---

paths:

- "tests/**/*"
- "e2e/**/*"
- "src/**/*.test.ts"
- "src/**/*.test.tsx"

---

# Testing & Verification Rules

1. **Red-Green-Refactor**: Write a failing test linked to a `REQ-*` ID before implementing production code.
2. **Never Weaken Assertions**: Do not relax tolerances, remove assertions, or skip tests to turn CI green.
3. **Dual-Target E2E**: Critical UI flows in `e2e/` must verify both the Vite server build AND the standalone `dist-singlehtml/mm-webclipviewer.html` opened directly via `file://`.
4. **Zero-Flake Locators**: Prefer accessible semantic locators (`getByRole`, `getByLabel`, `data-testid`) over brittle CSS class chains.
5. **A11y & Viewport Coverage**: UI tests cover Dark & Light themes, Wide (`1440×900`) & Narrow (`390×844`), keyboard shortcuts, and IME composition safety.
