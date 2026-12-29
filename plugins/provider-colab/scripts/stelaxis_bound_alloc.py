"""Run only Colab's allocation command with an account-verified API session."""

import os
import sys

from stelaxis_account_helper import parse_token, pending_backup, read_account, read_slot, same_identity


assignment_started = False


def refuse():
    sys.stderr.write("[stelaxis] bound allocation refused\n")
    sys.stderr.flush()
    os._exit(78 if assignment_started else 77)


def main():
    if len(sys.argv) < 5 or sys.argv[2] != "--config" or sys.argv[4] != "new":
        refuse()
    account_id = sys.argv[1]
    try:
        approved = read_account(account_id)
        identity = parse_token(approved)
        from colab_cli.client import Client
        from google.auth.transport.requests import AuthorizedSession
        from google.oauth2.credentials import Credentials
        original_init = Client.__init__
        original_assign = Client.assign
        if not callable(original_init) or not callable(original_assign):
            refuse()
    except Exception:
        refuse()

    def verify_slot():
        try:
            if (pending_backup() is not None or not same_identity(read_slot(), approved)
                    or not same_identity(read_account(account_id), approved)):
                refuse()
        except Exception:
            refuse()

    def verify_credentials(session):
        creds = getattr(session, "credentials", None)
        if (not isinstance(session, AuthorizedSession)
                or getattr(creds, "refresh_token", None) != identity["refresh_token"]
                or getattr(creds, "client_id", None) != identity["client_id"]):
            refuse()

    def pin_credentials(session):
        verify_credentials(session)
        try:
            # The next authorized request must refresh from the approved grant.
            # Cached access and reauthentication tokens are independent of the grant fields.
            fields = ("refresh_token", "client_id", "client_secret", "token_uri", "scopes")
            pinned = Credentials.from_authorized_user_info({key: identity[key] for key in fields if key in identity})
            session.credentials = pinned
            if session.credentials is not pinned or pinned.token is not None:
                refuse()
            verify_credentials(session)
        except Exception:
            refuse()

    # Check the actual HTTP session passed to Client, independent of the CLI's credential source.
    sessions = {}

    def checked_init(client, *args, **kwargs):
        matched = [value for value in (*args, *kwargs.values()) if isinstance(value, AuthorizedSession)]
        if len(matched) != 1:
            refuse()
        session = matched[0]
        pin_credentials(session)
        original_init(client, *args, **kwargs)
        sessions[id(client)] = session

    def checked_assign(client, *args, **kwargs):
        global assignment_started
        if assignment_started:
            refuse()
        verify_slot()
        pin_credentials(sessions.get(id(client)))
        assignment_started = True
        print("STELAXIS_ASSIGNMENT_STARTED", file=sys.stderr, flush=True)
        return original_assign(client, *args, **kwargs)

    verify_slot()
    Client.__init__ = checked_init
    Client.assign = checked_assign
    try:
        from colab_cli.cli import main as colab
    except Exception:
        refuse()
    sys.argv = ["colab", *sys.argv[2:]]
    return colab()


if __name__ == "__main__":
    sys.exit(main())

