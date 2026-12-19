"""symbols: allow slots 01-16

Revision ID: 0032_symbols_sixteen_slots
Revises: 0031_cards_status
Create Date: 2026-11-30

Motion cards keep using symbols 01-12; photo scratch uses 01-16. Slots 13-16
are created per group on the next symbols read.
"""

from alembic import op

revision = "0032_symbols_sixteen_slots"
down_revision = "0031_cards_status"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.execute(
        """
        ALTER TABLE symbols DROP CONSTRAINT IF EXISTS symbols_id_chk;
        ALTER TABLE symbols
            ADD CONSTRAINT symbols_id_chk CHECK (id ~ '^(0[1-9]|1[0-6])$');
        """
    )


def downgrade() -> None:
    op.execute(
        """
        DELETE FROM symbols WHERE id IN ('13', '14', '15', '16');
        ALTER TABLE symbols DROP CONSTRAINT IF EXISTS symbols_id_chk;
        ALTER TABLE symbols
            ADD CONSTRAINT symbols_id_chk CHECK (id ~ '^(0[1-9]|1[0-2])$');
        """
    )
