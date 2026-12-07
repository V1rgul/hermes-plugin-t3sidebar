// Packaged Desktop plugins default to off; this test helper has no package marker, so Hermes loads it without a browser decision.
const KEY = 'hermes.desktop.pluginDecisions.v2', ID = 'hermes-t3sidebar';
const decisions = () => JSON.parse(window.localStorage.getItem(KEY) || '{}');

export default {
	id: 't3webapp-enable-sidebar', name: 't3webapp-enable-sidebar',
	register() {
		try {
			if (ID in decisions()) return;
			window.localStorage.setItem(KEY, JSON.stringify({ ...decisions(), [ID]: true }));
			// Hermes reads decisions at startup; verify the write before reloading to avoid a loop if storage is blocked.
			if (decisions()[ID] === true) window.location.reload();
		} catch (_) {  }
	}
};
