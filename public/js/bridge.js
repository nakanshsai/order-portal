/**
 * The bridge drawn on the full-page messages. Its middle span is missing when something can't get
 * through (`gap`), is being lowered while the page keeps trying (`joining`), and lands when the
 * connection is back (`joined`). Used by the pages and by the server.
 */
export const bridge = (state) => `<svg class="bridge ${state}" viewBox="0 0 264 104" aria-hidden="true" focusable="false">
  <path class="water" d="M6 98H258"/>
  <path class="side" d="M6 34H88M36 34V88M36 88C36 62 58 52 88 49"/>
  <path class="side" d="M258 34H176M228 34V88M228 88C228 62 206 52 176 49"/>
  <path class="missing" d="M106 34H158M106 47.5C122 46 142 46 158 47.5"/>
  <path class="span" d="M106 34H158M106 47.5C122 46 142 46 158 47.5"/>
</svg>`;
