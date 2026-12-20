-- Demo orders from the first seed were posted with the order id as the "source" of the payment instead of the payment id.
-- The ledger stays append-only, with ONE narrow exception: inside a transaction that sets martify.ledger_source_repair = 'on',
-- a posting may have its source_id (and the reference that carries the same id) corrected. Amounts, lines, kind, order and
-- dates can never change, and nothing can be deleted.
CREATE OR REPLACE FUNCTION ledger_postings_guard() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND current_setting('martify.ledger_source_repair', true) = 'on'
     AND NEW.id = OLD.id AND NEW.kind = OLD.kind AND NEW.description = OLD.description AND NEW.source_type = OLD.source_type
     AND NEW.order_id IS NOT DISTINCT FROM OLD.order_id AND NEW.created_by_id IS NOT DISTINCT FROM OLD.created_by_id
     AND NEW.created_by_role = OLD.created_by_role AND NEW.reverses_id IS NOT DISTINCT FROM OLD.reverses_id AND NEW.created_at = OLD.created_at THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'The ledger cannot be changed or deleted. Post a reversing entry instead.';
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS ledger_postings_append_only ON "ledger_postings";
CREATE TRIGGER ledger_postings_append_only BEFORE UPDATE OR DELETE ON "ledger_postings" FOR EACH ROW EXECUTE FUNCTION ledger_postings_guard();
