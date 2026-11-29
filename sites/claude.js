/* Claude's native Read Aloud button identifies both the action row and the
 * reply. Its WebSocket audio bridge is bundled separately for the MAIN world.
 */
(() => {
  'use strict';
  const NATIVE = 'button[data-testid="action-bar-read-aloud"]';
  const CLIP = 'data-cgpt-ah-claude-clip';
  const BODY = '[data-testid="assistant-message"], .font-claude-response, .standard-markdown';

  const adapter = {
    id: 'claude',
    name: 'Claude',
    hosts: ['claude.ai'],
    actionRowSelector: `*:has(> ${NATIVE})`,
    turnSelector: '[data-message-id], [data-testid="assistant-message"], [data-is-streaming]',
    legacyAnchorSelector: NATIVE,
    isAssistantRowShape(row) {
      const native = row.querySelector(NATIVE);
      return Boolean(native && !native.hasAttribute('data-cgpt-ah-fallback'));
    },
    assistantContentText(row, _turn, textOf) {
      // Action bars can be siblings of the message body rather than children
      // of a stable turn wrapper. Walk only until that reply's body is found.
      for (let owner = row.parentElement; owner && owner.tagName !== 'MAIN'; owner = owner.parentElement) {
        const body = owner.querySelector(BODY);
        if (body) return textOf(body).trim();
      }
      return '';
    },
    findNativeReadAloudButton(scope) {
      return scope.querySelector(NATIVE);
    },
    isNativePlaying(button) {
      return button.getAttribute('data-state') === 'playing';
    },
    rowOwnsAudio(row, audio) {
      const clip = row.querySelector(NATIVE)?.getAttribute(CLIP);
      return Boolean(clip && audio?.getAttribute(CLIP) === clip);
    },
    shouldHijackAudio(audio) { return audio.hasAttribute(CLIP); },
    findOverflowButton() { return null; },
    readAloudMenuItem: /^\s*read aloud\s*$/i,
    findComposer() {
      return document.querySelector('[contenteditable="true"][role="textbox"], .ProseMirror, textarea');
    },
    chatColumn() { return document.querySelector('main'); },
    page: {
      install() { globalThis.__ahClaudeAudio?.install(); },
    },
  };
  (globalThis.__ahSites = globalThis.__ahSites || []).push(adapter);
})();
