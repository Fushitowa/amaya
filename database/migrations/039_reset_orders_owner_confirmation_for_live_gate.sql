-- Migration 039: Undo only the owner-confirmation values automatically backfilled by migration 038.
-- Explicit confirmations are preserved, including confirmations without a note.

UPDATE orders
   SET owner_confirmed_at = NULL,
       owner_confirmed_by = NULL
 WHERE payment_status = 'Paid'
   AND order_status <> 'Cancelled'
   AND owner_confirmation_note IS NULL
   AND owner_confirmed_at <=> COALESCE(paid_at, created_at)
   AND owner_confirmed_by <=> COALESCE(paid_by, created_by);
