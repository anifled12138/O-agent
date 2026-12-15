package agent

import (
	"axiom.local/agent/internal/domain"
	"axiom.local/agent/internal/storage"
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"strings"
	"time"
)

// SubmitShared starts exactly one ordinary cloud turn. It uses the same model,
// tool, permission and sandbox loop, and attaches the send key to the journal.
// Historical context is continued as messages; no live process is transported.
func (s *Service) SubmitShared(userID, conversationID, content, key string) (domain.TurnReceipt, error) {
	if strings.TrimSpace(content) == "" || key == "" {
		return domain.TurnReceipt{}, domain.ErrInvalid
	}
	ctx := storage.WithSharedSubmission(s.hostCtx, key)
	if receipt, routed, err := s.routeContinuationIntent(ctx, userID, conversationID, content); err != nil {
		return domain.TurnReceipt{}, err
	} else if routed {
		return receipt, nil
	}

	started := make(chan turnStart, 1)
	finished := make(chan error, 1)
	go func() {
		_, err := s.runTurnWithOptions(ctx, userID, conversationID, content, "", "", "", nil, "", started)
		finished <- err
	}()
	result := <-started
	if result.err == nil {
		go func() {
			if err := <-finished; err != nil {
				slog.Error("shared conversation turn terminated unsuccessfully", "conversation_id", conversationID, "turn_id", result.receipt.TurnID, "error_class", agentErrorClass(err))
			}
		}()
		return result.receipt, nil
	}
	if !errors.Is(result.err, domain.ErrBusy) {
		return result.receipt, result.err
	}
	now := time.Now().UTC()
	item := domain.InboxInput{ID: id("inbox"), ConversationID: conversationID, Content: content, Status: "queued", CreatedAt: now}
	if err := s.store.QueueAgentInput(ctx, userID, item); err != nil {
		return domain.TurnReceipt{}, err
	}
	go s.startNextInbox(userID, conversationID)
	return domain.TurnReceipt{ConversationID: conversationID, Status: "queued"}, nil
}

// Keep workspace selection identical for attachments, execution and checkpoint
// fingerprints, including when the optional project plugin is disabled.
func (s *Service) sharedWorkspace(ctx context.Context, userID, conversationID string) (string, bool, error) {
	record, err := s.store.SharedConversation(ctx, userID, conversationID)
	if errors.Is(err, domain.ErrNotFound) {
		return "", false, nil
	}
	if err != nil {
		return "", false, err
	}
	if record.Role != "owner" || record.Workdir == "" {
		return "", false, domain.ErrConflict
	}
	return record.Workdir, true, nil
}

// RetryShared preserves the normal retry safety checks while journaling receipt
// acceptance in the same transaction as the restarted turn.
func (s *Service) RetryShared(user, turnID, key string, content *string) (domain.TurnReceipt, error) {
	previous, input, err := s.store.RetryAgentTurnSeed(s.hostCtx, user, turnID)
	if err != nil {
		return domain.TurnReceipt{}, err
	}
	text := input.Content
	if content != nil {
		text = strings.TrimSpace(*content)
	}
	if text == "" || key == "" {
		return domain.TurnReceipt{}, domain.ErrInvalid
	}
	ctx := storage.WithSharedSubmission(s.hostCtx, key)
	started := make(chan turnStart, 1)
	finished := make(chan error, 1)
	go func() {
		_, err := s.runTurnWithOptions(ctx, user, previous.ConversationID, text, input.ID, turnID, "", content, "", started)
		finished <- err
	}()
	result := <-started
	if result.err == nil {
		go func() {
			if err := <-finished; err != nil {
				slog.Error("shared retry terminated unsuccessfully", "turn_id", result.receipt.TurnID, "error_class", agentErrorClass(err))
			}
		}()
	}
	return result.receipt, result.err
}

func (s *Service) sharedProjectContext(ctx context.Context, record storage.SharedConversation, localProjectID string) (domain.Project, error) {
	var project domain.Project
	if len(record.Transfer) > 0 {
		var archive struct {
			Project *domain.Project `json:"project"`
		}
		if err := json.Unmarshal(record.Transfer, &archive); err != nil {
			return project, err
		}
		if archive.Project != nil {
			project = *archive.Project
		}
	} else if localProjectID != "" {
		var err error
		project, err = s.store.Project(ctx, record.UserID, localProjectID)
		if err != nil {
			return project, err
		}
	}
	project.Workdir = record.Workdir
	return project, nil
}
