package storage_test

import (
	"axiom.local/agent/internal/domain"
	"axiom.local/agent/internal/storage"
	"context"
	"encoding/json"
	"errors"
	"testing"
	"time"
)

func TestSharedTransferRollbackAndRestartFence(t *testing.T) {
	ctx := context.Background()
	root := t.TempDir()
	store, user, c, g := runJournalFixtureAt(t, root, "shared_fence")
	defer func() {
		if store != nil {
			store.Close()
		}
	}()
	if _, err := store.BeginSharedTransfer(ctx, user, c.ID, "https://cloud.example", "node"); err != nil {
		t.Fatal(err)
	}
	if err := store.AbortUnpublishedSharedTransfer(ctx, user, c.ID); err != nil {
		t.Fatal(err)
	}
	current, err := store.Conversation(ctx, user, c.ID)
	if err != nil || current.ExecutionPaused {
		t.Fatal("failed preparation did not restore original execution state", current, err)
	}
	if _, err = store.SharedConversation(ctx, user, c.ID); !errors.Is(err, domain.ErrNotFound) {
		t.Fatal("rollback retained binding", err)
	}
	if _, err = store.BeginSharedTransfer(ctx, user, c.ID, "https://cloud.example", "node"); err != nil {
		t.Fatal(err)
	}
	if err = store.MarkSharedPublishing(ctx, user, c.ID); err != nil {
		t.Fatal(err)
	}
	if err = store.AbortUnpublishedSharedTransfer(ctx, user, c.ID); err != nil {
		t.Fatal(err)
	}
	if err = store.Close(); err != nil {
		t.Fatal(err)
	}
	store = nil
	store, err = storage.Open(root)
	if err != nil {
		t.Fatal(err)
	}
	binding, err := store.SharedConversation(ctx, user, c.ID)
	if err != nil || binding.State != "publishing" {
		t.Fatal("unknown cloud acceptance lost across restart", binding, err)
	}
	now := time.Now().UTC()
	input := domain.Message{ID: "shared_fenced_input", ConversationID: c.ID, Role: "user", Content: "must not execute", CreatedAt: now}
	turn := domain.AgentTurn{ID: "shared_fenced_turn", ConversationID: c.ID, ProviderID: c.ProviderID, AgentGenerationID: g.ID, AgentDefinitionDigest: g.DefinitionDigest, StartedAt: now, UpdatedAt: now}
	if err = store.StartAgentTurn(ctx, user, turn, input, json.RawMessage(`{}`)); !errors.Is(err, domain.ErrConflict) {
		t.Fatal("restart fence not consumed by execution journal", err)
	}
	detail, err := store.Conversation(ctx, user, c.ID)
	if err != nil || len(detail.Messages) != 0 {
		t.Fatal("fenced message committed", detail, err)
	}
}

func TestSharedImportAndReceiptRollbackAreAtomic(t *testing.T) {
	ctx := context.Background()
	root := t.TempDir()
	store, user, c, g := runJournalFixtureAt(t, root, "shared_atomic")
	defer store.Close()
	db := openRunJournalDB(t, root)
	defer db.Close()
	now := time.Now().UTC()
	imported := domain.ConversationDetail{Conversation: c, Messages: []domain.Message{{ID: "shared_import_message", ConversationID: "shared_import", Role: "user", Content: "history", CreatedAt: now}}}
	imported.ID = "shared_import"
	imported.PermissionProfile = domain.DefaultPermissionProfile()
	if _, err := db.ExecContext(ctx, `CREATE TRIGGER shared_fail_import BEFORE INSERT ON messages WHEN NEW.id='shared_import_message' BEGIN SELECT RAISE(ABORT,'injected import failure'); END`); err != nil {
		t.Fatal(err)
	}
	if err := store.ImportSharedConversation(ctx, imported, g, "node", t.TempDir(), "digest", json.RawMessage(`{"trace":[]}`)); err == nil {
		t.Fatal("injected import failure ignored")
	}
	for _, table := range []string{"conversations", "conversation_agent_bindings", "shared_conversations"} {
		column := "conversation_id"
		if table == "conversations" {
			column = "id"
		}
		var count int
		if err := db.QueryRowContext(ctx, "SELECT COUNT(*) FROM "+table+" WHERE "+column+"=?", imported.ID).Scan(&count); err != nil || count != 0 {
			t.Fatal("partial import survived", table, count, err)
		}
	}
	if _, err := db.ExecContext(ctx, `DROP TRIGGER shared_fail_import`); err != nil {
		t.Fatal(err)
	}
	if err := store.ImportSharedConversation(ctx, imported, g, "node", "durable-workdir", "digest", json.RawMessage(`{"trace":[]}`)); err != nil {
		t.Fatal(err)
	}
	if err := store.ActivateSharedConversation(ctx, user, imported.ID, "node"); err != nil {
		t.Fatal(err)
	}
	if err := store.BeginSharedSubmission(ctx, user, imported.ID, "send-key", "input-hash"); err != nil {
		t.Fatal(err)
	}
	if _, err := db.ExecContext(ctx, `CREATE TRIGGER shared_fail_receipt BEFORE UPDATE ON shared_submissions BEGIN SELECT RAISE(ABORT,'injected receipt failure'); END`); err != nil {
		t.Fatal(err)
	}
	input := domain.Message{ID: "shared_atomic_input", ConversationID: imported.ID, Role: "user", Content: "new work", CreatedAt: now}
	turn := domain.AgentTurn{ID: "shared_atomic_turn", ConversationID: imported.ID, ProviderID: c.ProviderID, AgentGenerationID: g.ID, AgentDefinitionDigest: g.DefinitionDigest, StartedAt: now, UpdatedAt: now}
	if err := store.StartAgentTurn(storage.WithSharedSubmission(ctx, "send-key"), user, turn, input, json.RawMessage(`{}`)); err == nil {
		t.Fatal("runtime started without durable acceptance")
	}
	if _, err := store.AgentTurn(ctx, user, turn.ID); !errors.Is(err, domain.ErrNotFound) {
		t.Fatal("failed receipt left a runnable turn", err)
	}
	detail, err := store.Conversation(ctx, user, imported.ID)
	if err != nil || len(detail.Messages) != 1 {
		t.Fatal("failed turn left an input", detail, err)
	}
	if _, err = db.ExecContext(ctx, `DROP TRIGGER shared_fail_receipt`); err != nil {
		t.Fatal(err)
	}
	if err = store.StartAgentTurn(storage.WithSharedSubmission(ctx, "send-key"), user, turn, input, json.RawMessage(`{}`)); err != nil {
		t.Fatal(err)
	}
	reopened, err := storage.OpenExisting(root)
	if err != nil {
		t.Fatal(err)
	}
	defer reopened.Close()
	_, receipt, err := reopened.SharedSubmission(ctx, user, imported.ID, "send-key")
	if err != nil {
		t.Fatal(err)
	}
	var accepted domain.TurnReceipt
	if err = json.Unmarshal(receipt, &accepted); err != nil || accepted.TurnID != turn.ID {
		t.Fatal("acceptance not durable", accepted, err)
	}
	binding, err := reopened.SharedConversation(ctx, user, imported.ID)
	if err != nil || binding.Workdir != "durable-workdir" || string(binding.Transfer) != `{"trace":[]}` {
		t.Fatal("execution workspace/archive not durable", binding, err)
	}
}

func TestSharedLegacyTaskPathsCannotExecuteTheSameConversation(t *testing.T) {
	ctx := context.Background()
	store, user, c, _ := runJournalFixture(t, "shared_legacy")
	defer store.Close()
	now := time.Now().UTC()
	if _, err := store.RegisterExecutionNode(ctx, storage.ExecutionNode{ID: "shared_legacy_node", UserID: user, Name: "PC", Platform: "windows", Capabilities: []string{"agent"}}, "shared-node-token"); err != nil {
		t.Fatal(err)
	}
	if _, err := store.HeartbeatExecutionNode(ctx, "shared-node-token", "windows", []string{"agent"}, now); err != nil {
		t.Fatal(err)
	}
	record, err := store.BeginSharedTransfer(ctx, user, c.ID, "https://cloud.example", "node")
	if err != nil {
		t.Fatal(err)
	}
	payload, err := json.Marshal(map[string]string{"conversationId": c.ID})
	if err != nil {
		t.Fatal(err)
	}
	task := storage.ExecutionTask{ID: "shared_legacy_task", UserID: user, NodeID: "shared_legacy_node", IdempotencyKey: "old-key", Payload: payload}
	if _, _, err = store.CreateExecutionTask(ctx, task, false, now); !errors.Is(err, domain.ErrConflict) {
		t.Fatal("old scheduler accepted shared conversation", err)
	}
	if err = store.AbortUnpublishedSharedTransfer(ctx, user, record.ConversationID); err != nil {
		t.Fatal(err)
	}
	if _, _, err = store.CreateExecutionTask(ctx, task, false, now); err != nil {
		t.Fatal(err)
	}
	if _, err = store.BeginSharedTransfer(ctx, user, c.ID, "https://cloud.example", "node"); !errors.Is(err, domain.ErrConflict) {
		t.Fatal("shared upload ignored active remote task", err)
	}
	if _, err = store.SharedConversation(ctx, user, c.ID); !errors.Is(err, domain.ErrNotFound) {
		t.Fatal("failed publish left a binding", err)
	}
}
