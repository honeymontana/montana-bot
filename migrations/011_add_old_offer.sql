-- Migration 011: /old loyalty prices and the free forever upgrade for yearly subscribers.
-- Additive only; safe to run more than once.

-- Montanium yearly and halfyearly subscribers get forever access for free.
-- Rows are never deleted: Tribute forgets people once their paid period ends.
CREATE TABLE IF NOT EXISTS forever_grants (
    telegram_id BIGINT PRIMARY KEY,
    period VARCHAR(20) NOT NULL,             -- yearly | halfyearly
    subscription_id BIGINT NOT NULL,
    expire_at TIMESTAMPTZ NOT NULL,          -- end of the paid period, as last seen in Tribute
    status VARCHAR(20) NOT NULL,             -- active (renews) | pre_cancelled | cancelled
    link TEXT NOT NULL,                      -- the subscription page in Tribute
    source VARCHAR(20) NOT NULL,             -- snapshot | old
    reminded_for TIMESTAMPTZ,                -- expire_at of the last renewal reminder
    reminded_at TIMESTAMPTZ,
    reminder_result VARCHAR(20),             -- sent | blocked | unreachable
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Every /old answer: who, which case, which forever price was shown.
CREATE TABLE IF NOT EXISTS old_offer_log (
    id BIGSERIAL PRIMARY KEY,
    telegram_id BIGINT NOT NULL,
    offer_case VARCHAR(30) NOT NULL,
    price INTEGER,                           -- forever price shown; 0 = free upgrade
    detail VARCHAR(30),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_old_offer_log_telegram_id ON old_offer_log (telegram_id);
CREATE INDEX IF NOT EXISTS idx_old_offer_log_created_at ON old_offer_log (created_at);

-- People the bot knows were in Montanium besides its main-group rows
-- (approved join requests to the extra chats require Montanium membership).
CREATE TABLE IF NOT EXISTS montanium_alumni (
    telegram_id BIGINT PRIMARY KEY,
    source VARCHAR(30) NOT NULL,             -- join_request | join_request_log | channel
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
