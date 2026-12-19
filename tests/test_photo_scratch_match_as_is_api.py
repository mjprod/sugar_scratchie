import pytest
from fastapi import HTTPException

from backend.cards import validate_photo_scratch_match_options


def test_match_as_is_rejects_combined_relock():
    with pytest.raises(HTTPException) as exc:
        validate_photo_scratch_match_options(as_is=True, relock=True)
    assert exc.value.status_code == 400
    assert "as_is cannot be combined" in exc.value.detail


def test_match_as_is_rejects_combined_nudge():
    with pytest.raises(HTTPException) as exc:
        validate_photo_scratch_match_options(as_is=True, scale=1.1)
    assert exc.value.status_code == 400
    assert "as_is cannot be combined" in exc.value.detail