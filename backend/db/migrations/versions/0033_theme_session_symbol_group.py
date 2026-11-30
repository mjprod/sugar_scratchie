"""theme_sessions: symbol group per season

Revision ID: 0033_theme_session_symbol_group
Revises: 0032_symbols_sixteen_slots
Create Date: 2026-11-30

A season picks the symbol pack players see while it is live. NULL means the
pack flagged as the game default. The Default season mirrors that flag.
"""

from alembic import op

revision = "0033_theme_session_symbol_group"
down_revision = "0032_symbols_sixteen_slots"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.execute(
        """
        ALTER TABLE theme_sessions
            ADD COLUMN IF NOT EXISTS symbol_group_id TEXT
            REFERENCES symbol_groups(id) ON DELETE SET NULL;

        CREATE INDEX IF NOT EXISTS theme_sessions_symbol_group_idx
            ON theme_sessions (symbol_group_id);

        UPDATE theme_sessions
        SET symbol_group_id = (
            SELECT id FROM symbol_groups WHERE is_default = true LIMIT 1
        )
        WHERE id = 'default';
        """
    )


def downgrade() -> None:
    op.execute(
        """
        DROP INDEX IF EXISTS theme_sessions_symbol_group_idx;
        ALTER TABLE theme_sessions DROP COLUMN IF EXISTS symbol_group_id;
        """
    )
