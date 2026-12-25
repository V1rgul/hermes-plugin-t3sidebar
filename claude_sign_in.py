"""Sign in to Claude Code again through Hermes's own in-app sign-in: Hermes runs `claude auth login` on this host, relays its page and the pasted code, and stops it on cancel or after 15 minutes. Claude Code alone keeps the login."""

import asyncio

from fastapi import HTTPException


async def start(request, limits):
	from hermes_cli.web_routers import oauth, oauth_cli_login

	def serving():
		provider = limits.claude_code_provider(limits.native_symbols())
		return provider if oauth_cli_login.cli_login_profile(provider) is not None else None

	provider = await asyncio.to_thread(serving)
	if provider is None:
		# Hermes's built-in `anthropic` sign-in makes a login of Hermes's own; it would not renew Claude Code's.
		raise HTTPException(409, "Hermes cannot run this sign-in here. Run `claude auth login` on the Hermes host.")
	started = await oauth.start_oauth_login(provider, request)
	return {"session": started["session_id"], "provider": provider}


async def poll(session, provider, wait):
	from hermes_cli.web_routers import oauth

	state = await oauth.poll_oauth_session(provider, session, wait=wait)
	return {"status": state["status"], "auth_url": state.get("auth_url"), "message": state.get("cli_message"), "error": state.get("error_message")}


async def submit(session, provider, code, request):
	from hermes_cli.web_models import OAuthSubmitBody
	from hermes_cli.web_routers import oauth

	await oauth.submit_oauth_code(provider, OAuthSubmitBody(session_id=session, code=code), request)
	return {"ok": True}


async def cancel(session, request):
	from hermes_cli.web_routers import oauth

	await oauth.cancel_oauth_session(session, request)
	return {"ok": True}
