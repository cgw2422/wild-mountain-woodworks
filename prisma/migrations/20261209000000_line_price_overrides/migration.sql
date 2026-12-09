-- Per-line price overrides on configured products and customer-facing price display settings.
ALTER TABLE "QuoteRevision" ADD COLUMN "showDiscounts" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "QuoteRevision" ADD COLUMN "showItemizedPricing" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "QuoteLineItem" ADD COLUMN "pricing" JSONB;
ALTER TABLE "OrderItem" ADD COLUMN "configGroup" TEXT;
ALTER TABLE "OrderItem" ADD COLUMN "pricing" JSONB;
ALTER TABLE "InvoiceLineItem" ADD COLUMN "configGroup" TEXT;
ALTER TABLE "InvoiceLineItem" ADD COLUMN "pricing" JSONB;
