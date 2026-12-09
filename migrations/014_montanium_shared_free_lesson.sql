ALTER TABLE montanium_v10_people ADD COLUMN IF NOT EXISTS pdf_sent_at TIMESTAMPTZ;
ALTER TABLE montanium_v10_people ADD COLUMN IF NOT EXISTS free_lesson_sent_at TIMESTAMPTZ;
ALTER TABLE montanium_v10_people ADD COLUMN IF NOT EXISTS last_join_click_at TIMESTAMPTZ;
ALTER TABLE montanium_v10_delivery ADD COLUMN IF NOT EXISTS enrollment_id UUID;
ALTER TABLE montanium_v10_delivery ADD COLUMN IF NOT EXISTS source_funnel TEXT;

CREATE TABLE IF NOT EXISTS montanium_free_lesson_delivery (
    request_key TEXT PRIMARY KEY,
    telegram_id BIGINT NOT NULL REFERENCES montanium_v10_people(telegram_id),
    enrollment_id UUID,
    source_funnel TEXT NOT NULL,
    telegram_message_id BIGINT,
    requested_at TIMESTAMPTZ NOT NULL,
    reported_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS montanium_free_lesson_unreported
    ON montanium_free_lesson_delivery (requested_at)
    WHERE telegram_message_id IS NOT NULL AND reported_at IS NULL;
