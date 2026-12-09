CREATE TABLE IF NOT EXISTS montanium_v10_people (
    telegram_id BIGINT PRIMARY KEY,
    enrollment_id UUID,
    segment TEXT,
    name TEXT,
    pdf_at TIMESTAMPTZ,
    join_at TIMESTAMPTZ,
    opted_out_at TIMESTAMPTZ,
    stopped_at TIMESTAMPTZ,
    last_touch_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS montanium_v10_delivery (
    telegram_id BIGINT NOT NULL REFERENCES montanium_v10_people(telegram_id),
    touch TEXT NOT NULL,
    due_at TIMESTAMPTZ NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    changed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    telegram_message_id BIGINT,
    PRIMARY KEY (telegram_id, touch)
);

CREATE INDEX IF NOT EXISTS montanium_v10_due ON montanium_v10_delivery (status, due_at);
