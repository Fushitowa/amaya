// Manual GCash payments (gateway off): the cashier types the 13-digit reference number from the
// customer's GCash receipt, and the checkout screen saves it at the start of the order notes as
// "GCash ref 1234567890123". These helpers read it back and keep the format in one place.

const GCASH_REFERENCE_PATTERN = /GCash ref (\d{13})(?!\d)/i;

export function extractGcashReference(notes) {
  const match = GCASH_REFERENCE_PATTERN.exec(String(notes ?? ""));
  return match ? match[1] : null;
}
