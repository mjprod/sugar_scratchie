"""themes: reuse a symbol-group bubble set or own one

Revision ID: 0034_theme_bubbles
Revises: 0033_theme_session_symbol_group
Create Date: 2026-11-30

A theme plays a symbol group's bubbles, or its own uploaded set.
"""

from alembic import op

revision = "0034_theme_bubbles"
down_revision = "0033_theme_session_symbol_group"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.execute(
        """
        ALTER TABLE themes
            ADD COLUMN IF NOT EXISTS bubble_mode TEXT NOT NULL DEFAULT 'reuse';

        ALTER TABLE themes
            ADD COLUMN IF NOT EXISTS bubble_group_id TEXT
            REFERENCES symbol_groups(id) ON DELETE SET NULL;

        ALTER TABLE themes DROP CONSTRAINT IF EXISTS themes_bubble_mode_chk;
        ALTER TABLE themes
            ADD CONSTRAINT themes_bubble_mode_chk
            CHECK (bubble_mode IN ('reuse', 'own'));

        CREATE INDEX IF NOT EXISTS themes_bubble_group_idx
            ON themes (bubble_group_id);
        """
    )


def downgrade() -> None:
    op.execute(
        """
        ALTER TABLE themes DROP CONSTRAINT IF EXISTS themes_bubble_mode_chk;
        DROP INDEX IF EXISTS themes_bubble_group_idx;
        ALTER TABLE themes DROP COLUMN IF EXISTS bubble_group_id;
        ALTER TABLE themes DROP COLUMN IF EXISTS bubble_mode;
        """
    )
