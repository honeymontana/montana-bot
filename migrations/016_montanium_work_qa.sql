CREATE TABLE IF NOT EXISTS montanium_work_qa (
    telegram_id BIGINT PRIMARY KEY REFERENCES montanium_v10_people(telegram_id),
    enrollment_id UUID NOT NULL,
    step SMALLINT NOT NULL DEFAULT 0 CHECK (step BETWEEN 0 AND 3),
    due_at TIMESTAMPTZ NOT NULL,
    first_sent_at TIMESTAMPTZ,
    reserved_at TIMESTAMPTZ,
    qa_entered_at TIMESTAMPTZ,
    finished_at TIMESTAMPTZ,
    finish_reason TEXT,
    sent_message_ids BIGINT[] NOT NULL DEFAULT '{}'
);

CREATE INDEX IF NOT EXISTS montanium_work_qa_due
    ON montanium_work_qa (due_at) WHERE finished_at IS NULL AND reserved_at IS NULL;
