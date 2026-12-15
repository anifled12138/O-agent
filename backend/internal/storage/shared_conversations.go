package storage

import (
	"axiom.local/agent/internal/domain"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"time"
)

// SharedConversation is an execution binding, not a second runnable transcript.
// Mirror snapshots are immutable local caches; the owner remains authoritative.
type SharedConversation struct {
	UserID         string          `json:"-"`
	ConversationID string          `json:"conversationId"`
	Role           string          `json:"role"`
	State          string          `json:"state"`
	ServerURL      string          `json:"serverUrl,omitempty"`
	NodeID         string          `json:"-"`
	Workdir        string          `json:"-"`
	ImportHash     string          `json:"-"`
	Revision       string          `json:"revision"`
	Transfer       json.RawMessage `json:"-"`
	Snapshot       json.RawMessage `json:"snapshot,omitempty"`
}

func (s *Store) migrateSharedConversations(ctx context.Context) error {
	_, err := s.db.ExecContext(ctx, `CREATE TABLE IF NOT EXISTS shared_conversations (
 user_id TEXT NOT NULL, conversation_id TEXT NOT NULL, role TEXT NOT NULL CHECK(role IN ('owner','mirror')),
 state TEXT NOT NULL, server_url TEXT NOT NULL DEFAULT '', node_id TEXT NOT NULL DEFAULT '', workdir TEXT NOT NULL DEFAULT '',
 import_hash TEXT NOT NULL DEFAULT '', revision TEXT NOT NULL DEFAULT '', snapshot_json BLOB NOT NULL DEFAULT '{}', transfer_json BLOB, original_paused INTEGER NOT NULL DEFAULT 0,
 PRIMARY KEY(user_id,conversation_id), FOREIGN KEY(conversation_id) REFERENCES conversations(id) ON DELETE CASCADE);
 CREATE TABLE IF NOT EXISTS shared_submissions (user_id TEXT NOT NULL,conversation_id TEXT NOT NULL,request_key TEXT NOT NULL,
 request_hash TEXT NOT NULL,receipt_json BLOB, PRIMARY KEY(user_id,conversation_id,request_key),
 FOREIGN KEY(conversation_id) REFERENCES conversations(id) ON DELETE CASCADE);`)
	return err
}
func (s *Store) SharedConversation(ctx context.Context, user, id string) (SharedConversation, error) {
	var v SharedConversation
	var snapshot, transfer []byte
	v.UserID = user
	v.ConversationID = id
	err := s.db.QueryRowContext(ctx, `SELECT role,state,server_url,node_id,workdir,import_hash,revision,snapshot_json,transfer_json FROM shared_conversations WHERE user_id=? AND conversation_id=?`, user, id).Scan(&v.Role, &v.State, &v.ServerURL, &v.NodeID, &v.Workdir, &v.ImportHash, &v.Revision, &snapshot, &transfer)
	if errors.Is(err, sql.ErrNoRows) {
		err = domain.ErrNotFound
	}
	v.Snapshot = snapshot
	v.Transfer = transfer
	return v, err
}
func (s *Store) SharedConversations(ctx context.Context, user string) ([]SharedConversation, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT s.conversation_id,s.role,s.state,s.server_url,s.revision FROM shared_conversations s JOIN conversations c ON c.id=s.conversation_id WHERE s.user_id=? AND c.deleted_at IS NULL ORDER BY s.conversation_id`, user)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make([]SharedConversation, 0)
	for rows.Next() {
		var v SharedConversation
		v.UserID = user
		if err = rows.Scan(&v.ConversationID, &v.Role, &v.State, &v.ServerURL, &v.Revision); err != nil {
			return nil, err
		}
		out = append(out, v)
	}
	return out, rows.Err()
}

// BeginSharedTransfer fences ALL local execution before reading/exporting context.
// A crash leaves a durable preparing binding, so retries never resume local work.
func (s *Store) BeginSharedTransfer(ctx context.Context, user, id, server, node string) (SharedConversation, error) {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return SharedConversation{}, err
	}
	defer tx.Rollback()
	var active int
	if err = tx.QueryRowContext(ctx, `SELECT (SELECT COUNT(*) FROM agent_turns WHERE user_id=? AND conversation_id=? AND status IN ('running','cancelling','awaiting_approval','needs_reconciliation'))+(SELECT COUNT(*) FROM agent_inbox WHERE user_id=? AND conversation_id=? AND status IN ('queued','claimed'))`, user, id, user, id).Scan(&active); err != nil {
		return SharedConversation{}, err
	}
	if err = sharedLegacyFenceTx(ctx, tx, user, id); err != nil {
		return SharedConversation{}, err
	}
	if active != 0 {
		return SharedConversation{}, fmt.Errorf("finish the active turn and queued messages before sharing: %w", domain.ErrConflict)
	}
	var owner string
	if err = tx.QueryRowContext(ctx, `SELECT user_id FROM conversations WHERE id=? AND user_id=? AND deleted_at IS NULL`, id, user).Scan(&owner); err != nil {
		return SharedConversation{}, err
	}
	_, err = tx.ExecContext(ctx, `INSERT INTO shared_conversations(user_id,conversation_id,role,state,server_url,node_id,original_paused) SELECT ?,?,'mirror','preparing',?,?,execution_paused FROM conversations WHERE id=? AND user_id=? ON CONFLICT(user_id,conversation_id) DO NOTHING`, user, id, server, node, id, user)
	if err != nil {
		return SharedConversation{}, err
	}
	var oldServer, oldNode, role string
	if err = tx.QueryRowContext(ctx, `SELECT server_url,node_id,role FROM shared_conversations WHERE user_id=? AND conversation_id=?`, user, id).Scan(&oldServer, &oldNode, &role); err != nil {
		return SharedConversation{}, err
	}
	if oldServer != server || oldNode != node || role != "mirror" {
		return SharedConversation{}, domain.ErrConflict
	}
	if _, err = tx.ExecContext(ctx, `UPDATE conversations SET execution_paused=1 WHERE id=? AND user_id=?`, id, user); err != nil {
		return SharedConversation{}, err
	}
	if err = tx.Commit(); err != nil {
		return SharedConversation{}, err
	}
	return s.SharedConversation(ctx, user, id)
}
func (s *Store) SaveSharedSnapshot(ctx context.Context, v SharedConversation) error {
	if !json.Valid(v.Snapshot) || v.ConversationID == "" || v.UserID == "" {
		return domain.ErrInvalid
	}
	result, err := s.db.ExecContext(ctx, `UPDATE shared_conversations SET state=?,revision=?,snapshot_json=? WHERE user_id=? AND conversation_id=? AND role=?`, v.State, v.Revision, []byte(v.Snapshot), v.UserID, v.ConversationID, v.Role)
	if err != nil {
		return err
	}
	n, err := result.RowsAffected()
	if err != nil {
		return err
	}
	if n != 1 {
		return domain.ErrNotFound
	}
	got, err := s.SharedConversation(ctx, v.UserID, v.ConversationID)
	if err != nil {
		return err
	}
	if got.State != v.State || got.Revision != v.Revision || string(got.Snapshot) != string(v.Snapshot) {
		return domain.ErrConflict
	}
	return nil
}

// ImportSharedConversation atomically binds the cloud model/generation, history,
// isolated workspace and ownership. Retry cannot replace an existing transcript.
func (s *Store) ImportSharedConversation(ctx context.Context, c domain.ConversationDetail, g domain.AgentGeneration, node, workdir, digest string, archive json.RawMessage) error {
	if c.ID == "" || c.UserID == "" || !c.PermissionProfile.Valid() || digest == "" || len(archive) > 0 && !json.Valid(archive) {
		return domain.ErrInvalid
	}
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	var prior string
	err = tx.QueryRowContext(ctx, `SELECT import_hash FROM shared_conversations WHERE user_id=? AND conversation_id=? AND role='owner' AND node_id=?`, c.UserID, c.ID, node).Scan(&prior)
	if err == nil {
		if prior != digest {
			return domain.ErrConflict
		}
		return nil
	}
	if !errors.Is(err, sql.ErrNoRows) {
		return err
	}
	if _, err = tx.ExecContext(ctx, `INSERT INTO conversations(id,user_id,title,provider_id,project_id,permission_profile,execution_paused,created_at,updated_at) VALUES(?,?,?,?,'',?,1,?,?)`, c.ID, c.UserID, c.Title, c.ProviderID, c.PermissionProfile, c.CreatedAt, c.UpdatedAt); err != nil {
		return err
	}
	result, err := tx.ExecContext(ctx, `INSERT INTO conversation_agent_bindings(conversation_id,user_id,generation_id,definition_digest,bound_at) SELECT ?,?,?,?,? FROM agent_generations WHERE id=? AND user_id=? AND definition_digest=?`, c.ID, c.UserID, g.ID, g.DefinitionDigest, time.Now().UTC(), g.ID, c.UserID, g.DefinitionDigest)
	if err != nil {
		return err
	}
	n, err := result.RowsAffected()
	if err != nil {
		return err
	}
	if n != 1 {
		return domain.ErrInvalid
	}
	for _, m := range c.Messages {
		if m.ID == "" || m.ConversationID != c.ID || (m.Role != "user" && m.Role != "assistant") || m.CreatedAt.IsZero() {
			return domain.ErrInvalid
		}
		if _, err = tx.ExecContext(ctx, `INSERT INTO messages(id,conversation_id,role,content,created_at) VALUES(?,?,?,?,?)`, m.ID, c.ID, m.Role, m.Content, m.CreatedAt); err != nil {
			return err
		}
	}
	if _, err = tx.ExecContext(ctx, `INSERT INTO shared_conversations(user_id,conversation_id,role,state,node_id,workdir,import_hash,transfer_json) VALUES(?,?,'owner','awaiting_activation',?,?,?,?)`, c.UserID, c.ID, node, workdir, digest, []byte(archive)); err != nil {
		return err
	}
	if err = tx.Commit(); err != nil {
		return err
	}
	got, err := s.Conversation(ctx, c.UserID, c.ID)
	if err != nil {
		return err
	}
	if len(got.Messages) != len(c.Messages) || got.ProviderID != c.ProviderID || !got.ExecutionPaused {
		return domain.ErrConflict
	}
	return nil
}
func (s *Store) ActivateSharedConversation(ctx context.Context, user, id, node string) error {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	result, err := tx.ExecContext(ctx, `UPDATE shared_conversations SET state='ready' WHERE user_id=? AND conversation_id=? AND role='owner' AND node_id=? AND state IN ('awaiting_activation','ready','running')`, user, id, node)
	if err != nil {
		return err
	}
	n, err := result.RowsAffected()
	if err != nil {
		return err
	}
	if n != 1 {
		return domain.ErrConflict
	}
	if _, err = tx.ExecContext(ctx, `UPDATE conversations SET execution_paused=0 WHERE id=? AND user_id=?`, id, user); err != nil {
		return err
	}
	if err = tx.Commit(); err != nil {
		return err
	}
	got, err := s.SharedConversation(ctx, user, id)
	if err != nil {
		return err
	}
	if got.State != "ready" {
		return domain.ErrConflict
	}
	return nil
}
func (s *Store) SharedSubmission(ctx context.Context, user, id, key string) (string, json.RawMessage, error) {
	var digest string
	var receipt []byte
	err := s.db.QueryRowContext(ctx, `SELECT request_hash,receipt_json FROM shared_submissions WHERE user_id=? AND conversation_id=? AND request_key=?`, user, id, key).Scan(&digest, &receipt)
	if errors.Is(err, sql.ErrNoRows) {
		err = domain.ErrNotFound
	}
	return digest, receipt, err
}
func (s *Store) BeginSharedSubmission(ctx context.Context, user, id, key, digest string) error {
	_, err := s.db.ExecContext(ctx, `INSERT INTO shared_submissions(user_id,conversation_id,request_key,request_hash) VALUES(?,?,?,?)`, user, id, key, digest)
	return err
}
func (s *Store) CompleteSharedSubmission(ctx context.Context, user, id, key string, receipt json.RawMessage) error {
	if !json.Valid(receipt) {
		return domain.ErrInvalid
	}
	_, err := s.db.ExecContext(ctx, `UPDATE shared_submissions SET receipt_json=? WHERE user_id=? AND conversation_id=? AND request_key=? AND receipt_json IS NULL`, []byte(receipt), user, id, key)
	if err != nil {
		return err
	}
	_, got, err := s.SharedSubmission(ctx, user, id, key)
	if err != nil {
		return err
	}
	if string(got) != string(receipt) {
		return domain.ErrConflict
	}
	return nil
}

// executionFenceTx is checked within the same transaction that starts/queues a
// turn. Paused/manual retry paths cannot revive an exported local conversation.
func executionFenceTx(ctx context.Context, tx *sql.Tx, user, id string) error {
	var count int
	if err := tx.QueryRowContext(ctx, `SELECT COUNT(*) FROM shared_conversations WHERE user_id=? AND conversation_id=? AND (role='mirror' OR state='awaiting_activation')`, user, id).Scan(&count); err != nil {
		return err
	}
	if count != 0 {
		return fmt.Errorf("conversation execution belongs to the cloud; synchronize and send through the shared conversation API: %w", domain.ErrConflict)
	}
	return nil
}

func (s *Store) FreezeSharedTransfer(ctx context.Context, v SharedConversation) error {
	if !json.Valid(v.Transfer) {
		return domain.ErrInvalid
	}
	_, err := s.db.ExecContext(ctx, `UPDATE shared_conversations SET transfer_json=? WHERE user_id=? AND conversation_id=? AND role='mirror' AND transfer_json IS NULL`, []byte(v.Transfer), v.UserID, v.ConversationID)
	if err != nil {
		return err
	}
	got, err := s.SharedConversation(ctx, v.UserID, v.ConversationID)
	if err != nil {
		return err
	}
	if string(got.Transfer) != string(v.Transfer) {
		return domain.ErrConflict
	}
	return nil
}
func (s *Store) SharedPendingSubmissions(ctx context.Context, user, id string) (int, error) {
	var n int
	err := s.db.QueryRowContext(ctx, `SELECT COUNT(*) FROM shared_submissions WHERE user_id=? AND conversation_id=? AND receipt_json IS NULL`, user, id).Scan(&n)
	return n, err
}

// EnsureSharedMirror creates a local cache identity atomically. It never imports
// cloud credentials or replaces an existing runnable local conversation.
func (s *Store) EnsureSharedMirror(ctx context.Context, c domain.Conversation, g domain.AgentGeneration, server, node string) error {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	var role, oldServer, oldNode string
	err = tx.QueryRowContext(ctx, `SELECT role,server_url,node_id FROM shared_conversations WHERE user_id=? AND conversation_id=?`, c.UserID, c.ID).Scan(&role, &oldServer, &oldNode)
	if err == nil {
		if role != "mirror" || oldServer != server || oldNode != node {
			return domain.ErrConflict
		}
		return nil
	}
	if !errors.Is(err, sql.ErrNoRows) {
		return err
	}
	providerID := "shared_ref_" + c.ID
	if _, err = tx.ExecContext(ctx, `INSERT INTO providers(id,user_id,name,kind,base_url,model,context_window,api_key_cipher,api_key_nonce,created_at,updated_at) VALUES(?,?,?,'remote-node','','',131072,X'',X'',?,?)`, providerID, c.UserID, "云端会话模型", c.CreatedAt, c.UpdatedAt); err != nil {
		return err
	}
	if _, err = tx.ExecContext(ctx, `INSERT INTO conversations(id,user_id,title,provider_id,project_id,permission_profile,execution_paused,created_at,updated_at) VALUES(?,?,?,?,'',?,1,?,?)`, c.ID, c.UserID, c.Title, providerID, c.PermissionProfile, c.CreatedAt, c.UpdatedAt); err != nil {
		return err
	}
	if _, err = tx.ExecContext(ctx, `INSERT INTO conversation_agent_bindings(conversation_id,user_id,generation_id,definition_digest,bound_at) VALUES(?,?,?,?,?)`, c.ID, c.UserID, g.ID, g.DefinitionDigest, time.Now().UTC()); err != nil {
		return err
	}
	if _, err = tx.ExecContext(ctx, `INSERT INTO shared_conversations(user_id,conversation_id,role,state,server_url,node_id) VALUES(?,?,'mirror','syncing',?,?)`, c.UserID, c.ID, server, node); err != nil {
		return err
	}
	if err = tx.Commit(); err != nil {
		return err
	}
	got, err := s.SharedConversation(ctx, c.UserID, c.ID)
	if err != nil {
		return err
	}
	if got.Role != "mirror" || got.ServerURL != server {
		return domain.ErrConflict
	}
	return nil
}
func (s *Store) UpdateSharedProvider(ctx context.Context, user, id, providerID string) error {
	result, err := s.db.ExecContext(ctx, `UPDATE conversations SET provider_id=?,updated_at=? WHERE id=? AND user_id=? AND EXISTS(SELECT 1 FROM providers WHERE id=? AND user_id=? AND kind!='remote-node') AND NOT EXISTS(SELECT 1 FROM agent_turns WHERE conversation_id=? AND status IN ('running','cancelling','awaiting_approval'))`, providerID, time.Now().UTC(), id, user, providerID, user, id)
	if err != nil {
		return err
	}
	n, err := result.RowsAffected()
	if err != nil {
		return err
	}
	if n != 1 {
		return domain.ErrConflict
	}
	got, err := s.Conversation(ctx, user, id)
	if err != nil {
		return err
	}
	if got.ProviderID != providerID {
		return domain.ErrConflict
	}
	return nil
}

func (s *Store) MarkSharedPublishing(ctx context.Context, user, id string) error {
	_, err := s.db.ExecContext(ctx, `UPDATE shared_conversations SET state='publishing' WHERE user_id=? AND conversation_id=? AND role='mirror' AND state IN ('preparing','publishing','sync_error')`, user, id)
	return err
}
func (s *Store) AbortUnpublishedSharedTransfer(ctx context.Context, user, id string) error {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if _, err = tx.ExecContext(ctx, `UPDATE conversations SET execution_paused=(SELECT original_paused FROM shared_conversations WHERE user_id=? AND conversation_id=?) WHERE id=? AND user_id=? AND EXISTS(SELECT 1 FROM shared_conversations WHERE user_id=? AND conversation_id=? AND role='mirror' AND state='preparing')`, user, id, id, user, user, id); err != nil {
		return err
	}
	if _, err = tx.ExecContext(ctx, `DELETE FROM shared_conversations WHERE user_id=? AND conversation_id=? AND role='mirror' AND state='preparing'`, user, id); err != nil {
		return err
	}
	return tx.Commit()
}

// Shared request keys follow the actual runtime journal transaction. A lost HTTP
// response or crash cannot separate acceptance from the started/queued input.
type sharedSubmissionContextKey struct{}

func WithSharedSubmission(ctx context.Context, key string) context.Context {
	return context.WithValue(ctx, sharedSubmissionContextKey{}, key)
}
func persistSharedReceiptTx(ctx context.Context, tx *sql.Tx, user, id string, receipt domain.TurnReceipt) error {
	key, _ := ctx.Value(sharedSubmissionContextKey{}).(string)
	if key == "" {
		return nil
	}
	raw, err := json.Marshal(receipt)
	if err != nil {
		return err
	}
	result, err := tx.ExecContext(ctx, `UPDATE shared_submissions SET receipt_json=? WHERE user_id=? AND conversation_id=? AND request_key=? AND receipt_json IS NULL`, raw, user, id, key)
	if err != nil {
		return err
	}
	n, err := result.RowsAffected()
	if err != nil {
		return err
	}
	if n != 1 {
		return domain.ErrConflict
	}
	return nil
}
func (s *Store) AbortUnacceptedSharedSubmission(ctx context.Context, user, id, key string) error {
	_, err := s.db.ExecContext(ctx, `DELETE FROM shared_submissions WHERE user_id=? AND conversation_id=? AND request_key=? AND receipt_json IS NULL`, user, id, key)
	return err
}

func (s *Store) ClearUnacceptedSharedSubmissions(ctx context.Context, user, id string) error {
	_, err := s.db.ExecContext(ctx, `DELETE FROM shared_submissions WHERE user_id=? AND conversation_id=? AND receipt_json IS NULL`, user, id)
	return err
}

type sharedForkKey struct{}

func WithSharedFork(ctx context.Context, key string) context.Context {
	return context.WithValue(ctx, sharedForkKey{}, key)
}
func SharedForkKey(ctx context.Context) string {
	key, _ := ctx.Value(sharedForkKey{}).(string)
	return key
}
func bindSharedForkTx(ctx context.Context, tx *sql.Tx, user, source, branch string) error {
	if SharedForkKey(ctx) == "" {
		return nil
	}
	result, err := tx.ExecContext(ctx, `INSERT INTO shared_conversations(user_id,conversation_id,role,state,node_id,workdir,import_hash,transfer_json) SELECT user_id,?,'owner','ready',node_id,workdir,?,json_object('project',json_extract(transfer_json,'$.project')) FROM shared_conversations WHERE user_id=? AND conversation_id=? AND role='owner' AND state='ready'`, branch, SharedForkKey(ctx), user, source)
	if err != nil {
		return err
	}
	n, err := result.RowsAffected()
	if err != nil {
		return err
	}
	if n != 1 {
		return domain.ErrConflict
	}
	return nil
}

func SharedSubmissionKey(ctx context.Context) string {
	key, _ := ctx.Value(sharedSubmissionContextKey{}).(string)
	return key
}

// Adopt an idle conversation on the cloud itself. There is no process transfer:
// the existing workspace and stable generation stay owned by the same runtime.
func (s *Store) AdoptCloudConversation(ctx context.Context, user, id, workdir, providerID string) error {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	var active int
	if err = tx.QueryRowContext(ctx, `SELECT (SELECT COUNT(*) FROM agent_turns WHERE user_id=? AND conversation_id=? AND status IN ('running','cancelling','awaiting_approval','needs_reconciliation'))+(SELECT COUNT(*) FROM agent_inbox WHERE user_id=? AND conversation_id=? AND status IN ('queued','claimed'))`, user, id, user, id).Scan(&active); err != nil {
		return err
	}
	if err = sharedLegacyFenceTx(ctx, tx, user, id); err != nil {
		return err
	}
	if active != 0 {
		return domain.ErrConflict
	}
	var kind string
	if err = tx.QueryRowContext(ctx, `SELECT kind FROM providers WHERE user_id=? AND id=?`, user, providerID).Scan(&kind); err != nil {
		return err
	}
	if kind == DeviceModelReferenceKind {
		return domain.ErrInvalid
	}
	result, err := tx.ExecContext(ctx, `INSERT INTO shared_conversations(user_id,conversation_id,role,state,node_id,workdir) SELECT user_id,id,'owner','ready','web',? FROM conversations WHERE user_id=? AND id=? AND deleted_at IS NULL ON CONFLICT(user_id,conversation_id) DO NOTHING`, workdir, user, id)
	if err != nil {
		return err
	}
	n, err := result.RowsAffected()
	if err != nil {
		return err
	}
	if n == 0 {
		var role string
		if err = tx.QueryRowContext(ctx, `SELECT role FROM shared_conversations WHERE user_id=? AND conversation_id=?`, user, id).Scan(&role); err != nil {
			return err
		}
		if role != "owner" {
			return domain.ErrConflict
		}
	}
	if _, err = tx.ExecContext(ctx, `UPDATE conversations SET provider_id=?,updated_at=? WHERE id=? AND user_id=? AND deleted_at IS NULL`, providerID, time.Now().UTC(), id, user); err != nil {
		return err
	}
	if err = tx.Commit(); err != nil {
		return err
	}
	record, err := s.SharedConversation(ctx, user, id)
	if err != nil {
		return err
	}
	if record.Role != "owner" || record.Workdir != workdir {
		return domain.ErrConflict
	}
	return nil
}

// The legacy task scheduler cannot enqueue another execution segment for a
// conversation already owned by the shared-conversation runtime.
func sharedTaskFenceTx(ctx context.Context, tx *sql.Tx, user string, payload json.RawMessage) error {
	var in struct {
		ConversationID       string `json:"conversationId"`
		SourceConversationID string `json:"sourceConversationId"`
	}
	if err := json.Unmarshal(payload, &in); err != nil {
		if json.Valid(payload) {
			return nil
		}
		return err
	}
	for _, id := range []string{in.ConversationID, in.SourceConversationID} {
		if id == "" {
			continue
		}
		var count int
		if err := tx.QueryRowContext(ctx, `SELECT COUNT(*) FROM shared_conversations WHERE user_id=? AND conversation_id=?`, user, id).Scan(&count); err != nil {
			return err
		}
		if count > 0 {
			return fmt.Errorf("此会话已使用云端统一执行，不能另起旧任务：%w", domain.ErrConflict)
		}
	}
	return nil
}

func sharedLegacyFenceTx(ctx context.Context, tx *sql.Tx, user, id string) error {
	var count int
	if err := tx.QueryRowContext(ctx, `SELECT COUNT(*) FROM execution_tasks WHERE user_id=? AND (json_extract(payload_json,'$.conversationId')=? OR json_extract(payload_json,'$.sourceConversationId')=?) AND (status NOT IN ('completed','incomplete','reported_succeeded','reported_failed','cancelled') OR (status='reported_succeeded' AND json_extract(payload_json,'$.sourceConversationId')=?))`, user, id, id, id).Scan(&count); err != nil {
		return err
	}
	if count > 0 {
		return fmt.Errorf("已有远程任务仍在执行或结果尚未导入，请先完成任务与产物同步：%w", domain.ErrConflict)
	}
	return nil
}
