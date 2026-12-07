// Use Desktop's Codicon font to verify project glyphs instead of the shared test SDK's fallback folder icon.
import { createElement as h } from 'react';
import '@vscode/codicons/dist/codicon.css';
export * from '../tests/sdk.mock.mjs';
export function Codicon({ name, size, className = '', style, ...props }) {
  return h('i', { ...props, 'data-codicon': name, 'aria-hidden': true, className: `codicon codicon-${name} ${className}`.trim(), style: { fontSize: size, ...style } });
}
