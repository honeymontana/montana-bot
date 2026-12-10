CREATE TABLE IF NOT EXISTS montanium_eg_python_runs (
    enrollment_id UUID PRIMARY KEY,
    telegram_id BIGINT NOT NULL,
    segment TEXT,
    name TEXT,
    source_funnel TEXT NOT NULL,
    opened SMALLINT NOT NULL DEFAULT 0,
    version INTEGER NOT NULL DEFAULT 0,
    next_action TEXT,
    due_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS montanium_eg_python_due
    ON montanium_eg_python_runs (due_at) WHERE due_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS montanium_eg_python_contact
    ON montanium_eg_python_runs (telegram_id);

CREATE TABLE IF NOT EXISTS montanium_eg_python_lessons (
    enrollment_id UUID NOT NULL REFERENCES montanium_eg_python_runs(enrollment_id),
    lesson SMALLINT NOT NULL,
    requested_at TIMESTAMPTZ NOT NULL,
    telegram_message_id BIGINT,
    retryable BOOLEAN NOT NULL DEFAULT FALSE,
    reported_at TIMESTAMPTZ,
    PRIMARY KEY (enrollment_id, lesson)
);

CREATE INDEX IF NOT EXISTS montanium_eg_python_unreported
    ON montanium_eg_python_lessons (requested_at)
    WHERE telegram_message_id IS NOT NULL AND reported_at IS NULL;

-- New sales jobs use eg_pending / eg_sending so previous bot releases skip them.
CREATE INDEX IF NOT EXISTS montanium_eg_python_drip_due
    ON montanium_v10_delivery (status, due_at) WHERE status IN ('eg_pending', 'eg_sending');
