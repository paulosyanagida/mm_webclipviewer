---

paths:

- "src/ui/**/*"
- "src/styles/**/*"

---

# Frontend UI & Neutral Workspace DS v3.14.0 Rules

1. **Semantic Tokens Only**: Never use literal hex/rgb colors in `src/ui/**`. Always reference CSS custom properties defined in `src/styles/tokens.css` (e.g., `var(--surface-base)`, `var(--text-primary)`, `var(--state-selected)`).
2. **State Precedence**: Maintain `Active/Selected > Hover > Default` across all interactive buttons, tabs, nav rows, and list items. Hover styles must NOT overwrite `[aria-pressed="true"]`, `[aria-selected="true"]`, or `[aria-current="true"]`.
3. **Inline Dismiss `×` Buttons**: Tag remove, link unlink, filter chip remove, and search clear `×` buttons must use transparent hover background and brighten icon color to `var(--text-primary)` only.
4. **DS-6 through DS-12**:
   - DS-6: Bare monospace `tabular-nums` counts; show `0` on right-inspector `引用` / `リンク` / `バックリンク` headings (never write `なし` or `引用なし`).
   - DS-7: Use `解除` only for links; use `削除` everywhere else (`完全削除` only in Trash purge).
   - DS-9: Zero permanent helper prose in chrome or modals; move hints to tooltips (`title` / `aria-label`).
   - DS-10: Filter checkboxes use `Checkbox/Tone=Neutral` (pure achromatic, no accent blue).
   - DS-12: Chips/badges nested inside hovered/selected rows use `var(--chip-adaptive)` / `var(--chip-adaptive-strong)`.
5. **Accessibility**: Every icon button needs `aria-label` and `title`. Respect IME composition (`e.nativeEvent.isComposing`), roving tabindex on tablists/toolbars/trees, and `>= 44×44px` hit areas under `@media (pointer: coarse)`.
6. **Zero Direct Tauri Imports**: UI reads data and dispatches mutations exclusively through `src/state/` and `BackendPort`.
