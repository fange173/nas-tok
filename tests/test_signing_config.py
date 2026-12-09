from secrets import token_urlsafe

import pytest

from app import auth


@pytest.mark.parametrize("value", ["", "short", "change-me-to-a-long-random-secret-in-production"])
def test_rejects_unconfigured_or_example_key(monkeypatch, value):
    monkeypatch.setattr(auth, "SECRET_KEY", value)
    with pytest.raises(RuntimeError, match="SECRET_KEY"):
        auth.validate_signing_key()


def test_accepts_runtime_generated_key(monkeypatch):
    monkeypatch.setattr(auth, "SECRET_KEY", token_urlsafe(32))
    auth.validate_signing_key()
