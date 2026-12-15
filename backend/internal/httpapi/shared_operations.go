package httpapi

import (
	"axiom.local/agent/internal/domain"
	"axiom.local/agent/internal/storage"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/url"
	"strings"
)

// Shared operations execute only on the authoritative owner. Mirrors never invoke
// their own runtime for cloud turns, even when that runtime has matching IDs.
type sharedOperationInput struct {
	Operation     string  `json:"operation"`
	TurnID        string  `json:"turnId"`
	Revision      string  `json:"revision"`
	Content       *string `json:"content,omitempty"`
	Outcome       string  `json:"outcome,omitempty"`
	Note          string  `json:"note,omitempty"`
	Instruction   string  `json:"instruction,omitempty"`
	MaxSteps      *int    `json:"maxSteps,omitempty"`
	MaxModelCalls *int    `json:"maxModelCalls,omitempty"`
}

func (s *Server) sharedOperation(w http.ResponseWriter, r *http.Request) {
	unlock := s.lockSharedConversation(r.PathValue("id"))
	defer unlock()
	var in sharedOperationInput
	if !decode(w, r, &in) {
		return
	}
	key := strings.TrimSpace(r.Header.Get("Idempotency-Key"))
	if in.TurnID == "" || key == "" || len(key) > 128 {
		fail(w, domain.ErrInvalid)
		return
	}
	record, err := s.store.SharedConversation(r.Context(), s.workspaceID, r.PathValue("id"))
	if err != nil {
		fail(w, err)
		return
	}
	if record.Role == "mirror" {
		b, e := s.mirrorBinding(record)
		if e != nil {
			fail(w, e)
			return
		}
		record.State = "syncing"
		if e = s.store.SaveSharedSnapshot(r.Context(), record); e != nil {
			fail(w, e)
			return
		}
		var result json.RawMessage
		if e = s.sharedRemoteJSON(r.Context(), b, "POST", "/conversations/"+url.PathEscape(record.ConversationID)+"/operations", sharedWire{Body: in, Headers: map[string]string{"Idempotency-Key": key}}, &result); e != nil {
			fail(w, e)
			return
		}
		if in.Operation == "fork" {
			var created domain.ConversationDetail
			if e = json.Unmarshal(result, &created); e != nil {
				fail(w, e)
				return
			}
			if created.ParentConversationID != record.ConversationID {
				fail(w, domain.ErrConflict)
				return
			}
			g, e := s.evolution.Stable(r.Context(), s.workspaceID)
			if e != nil {
				fail(w, e)
				return
			}
			created.UserID = s.workspaceID
			if e = s.store.EnsureSharedMirror(r.Context(), created.Conversation, g, b.ServerURL, b.NodeID); e != nil {
				fail(w, e)
				return
			}
			branch, e := s.store.SharedConversation(r.Context(), s.workspaceID, created.ID)
			if e != nil {
				fail(w, e)
				return
			}
			if _, e = s.sharedMirrorSync(r.Context(), branch); e != nil {
				fail(w, e)
				return
			}
		}
		if _, e = s.sharedMirrorSync(r.Context(), record); e != nil {
			fail(w, e)
			return
		}
		write(w, 200, result)
		return
	}
	turn, err := s.store.AgentTurn(r.Context(), s.workspaceID, in.TurnID)
	if err != nil {
		fail(w, err)
		return
	}
	if turn.ConversationID != record.ConversationID {
		fail(w, domain.ErrNotFound)
		return
	}
	// Retry acceptance is atomic with starting the new turn. A lost HTTP response
	// returns its prior durable receipt, regardless of the now-advanced revision.
	if in.Operation == "retry" {
		digest := sharedHash([]any{"retry", in.TurnID, in.Content})
		prior, receipt, e := s.store.SharedSubmission(r.Context(), s.workspaceID, record.ConversationID, key)
		if e == nil && prior != digest {
			fail(w, domain.ErrConflict)
			return
		}
		if e == nil && len(receipt) > 0 {
			write(w, 202, receipt)
			return
		}
		if e != nil && !errors.Is(e, domain.ErrNotFound) {
			fail(w, e)
			return
		}
		if e == nil {
			if e = s.store.AbortUnacceptedSharedSubmission(r.Context(), s.workspaceID, record.ConversationID, key); e != nil {
				fail(w, e)
				return
			}
		}
		current, e := s.sharedOwnerSnapshot(r.Context(), record)
		if e != nil {
			fail(w, e)
			return
		}
		if current.State != "ready" || current.Revision != in.Revision {
			fail(w, domain.ErrConflict)
			return
		}
		if e = s.store.BeginSharedSubmission(r.Context(), s.workspaceID, record.ConversationID, key, digest); e != nil {
			fail(w, e)
			return
		}
		_, e = s.agent.RetryShared(s.workspaceID, in.TurnID, key, in.Content)
		_, accepted, readErr := s.store.SharedSubmission(context.WithoutCancel(r.Context()), s.workspaceID, record.ConversationID, key)
		if readErr != nil {
			fail(w, errors.Join(e, readErr))
			return
		}
		if len(accepted) > 0 {
			write(w, 202, accepted)
			return
		}
		abortErr := s.store.AbortUnacceptedSharedSubmission(context.WithoutCancel(r.Context()), s.workspaceID, record.ConversationID, key)
		if e == nil {
			e = domain.ErrConflict
		}
		fail(w, errors.Join(e, abortErr))
		return
	}
	switch in.Operation {
	case "reconcile":
		body, e := json.Marshal(map[string]string{"outcome": in.Outcome, "note": in.Note})
		if e != nil {
			fail(w, e)
			return
		}
		req := r.Clone(r.Context())
		req.Body = http.NoBody
		req.Body = ioBody(body)
		req.SetPathValue("id", in.TurnID)
		s.turnReconcile(w, req)
	case "continue":
		result, e := s.agent.ContinueTurn(r.Context(), s.workspaceID, in.TurnID, in.Instruction, key, in.MaxSteps, in.MaxModelCalls)
		if e != nil {
			fail(w, e)
			return
		}
		write(w, 202, result)
	case "fork":
		current, e := s.sharedOwnerSnapshot(r.Context(), record)
		if e != nil {
			fail(w, e)
			return
		}
		if current.State != "ready" {
			fail(w, domain.ErrConflict)
			return
		}
		created, e := s.agent.ForkConversation(storage.WithSharedFork(r.Context(), key), s.workspaceID, in.TurnID)
		if e != nil {
			fail(w, e)
			return
		}
		branch, e := s.store.SharedConversation(r.Context(), s.workspaceID, created.ID)
		if e != nil {
			fail(w, e)
			return
		}
		if branch.Role != "owner" || branch.Workdir != record.Workdir {
			fail(w, domain.ErrConflict)
			return
		}
		write(w, 201, created)
	default:
		fail(w, domain.ErrInvalid)
	}
}
func ioBody(data []byte) *sharedReadCloser { return &sharedReadCloser{Reader: bytes.NewReader(data)} }

type sharedReadCloser struct{ *bytes.Reader }

func (*sharedReadCloser) Close() error { return nil }

func (s *Server) sharedMetadata(w http.ResponseWriter, r *http.Request) {
	unlock := s.lockSharedConversation(r.PathValue("id"))
	defer unlock()
	var in struct {
		Title     *string `json:"title"`
		ProjectID *string `json:"projectId"`
	}
	if !decode(w, r, &in) {
		return
	}
	if (in.Title == nil) == (in.ProjectID == nil) {
		fail(w, domain.ErrInvalid)
		return
	}
	record, err := s.store.SharedConversation(r.Context(), s.workspaceID, r.PathValue("id"))
	if err != nil {
		fail(w, err)
		return
	}
	if record.Role == "mirror" {
		if in.ProjectID != nil {
			// Folder grouping belongs to this computer. It does not move cloud execution
			// into a local project or rewrite the original project's files.
			if err = s.store.UpdateConversationProject(r.Context(), s.workspaceID, record.ConversationID, *in.ProjectID); err != nil {
				fail(w, err)
				return
			}
		} else {
			b, e := s.mirrorBinding(record)
			if e != nil {
				fail(w, e)
				return
			}
			var remote domain.ConversationDetail
			if e = s.sharedRemoteJSON(r.Context(), b, "PATCH", "/conversations/"+url.PathEscape(record.ConversationID)+"/metadata", in, &remote); e != nil {
				fail(w, e)
				return
			}
		}
		snapshot, e := s.sharedMirrorSync(r.Context(), record)
		if e != nil {
			fail(w, e)
			return
		}
		write(w, 200, snapshot.Conversation)
		return
	}
	if in.Title != nil {
		err = s.store.UpdateConversationTitle(r.Context(), s.workspaceID, record.ConversationID, *in.Title)
	} else {
		err = s.store.UpdateConversationProject(r.Context(), s.workspaceID, record.ConversationID, *in.ProjectID)
	}
	if err != nil {
		fail(w, err)
		return
	}
	snapshot, err := s.sharedOwnerSnapshot(r.Context(), record)
	if err != nil {
		fail(w, err)
		return
	}
	write(w, 200, snapshot.Conversation)
}
