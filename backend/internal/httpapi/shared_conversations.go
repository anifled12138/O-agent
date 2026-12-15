package httpapi

import (
	"axiom.local/agent/internal/artifactstore"
	"axiom.local/agent/internal/deviceaccount"
	"axiom.local/agent/internal/domain"
	"axiom.local/agent/internal/storage"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"
)

type sharedFile struct {
	Path            string `json:"path"`
	ArtifactID      string `json:"artifactId"`
	SHA256          string `json:"sha256"`
	ByteSize        int64  `json:"byteSize"`
	Mode            uint32 `json:"mode"`
	LocalArtifactID string `json:"localArtifactId,omitempty"`
}
type sharedTurn struct {
	domain.AgentTurn
	Archived bool `json:"archived,omitempty"`
}
type sharedSnapshot struct {
	Conversation domain.ConversationDetail `json:"conversation"`
	Turns        []sharedTurn              `json:"turns"`
	Trace        []domain.TraceEvent       `json:"trace"`
	Files        []sharedFile              `json:"files"`
	Revision     string                    `json:"revision"`
	State        string                    `json:"state"`
	Error        string                    `json:"error,omitempty"`
}
type sharedImport struct {
	SourceWorkdir string                    `json:"sourceWorkdir,omitempty"`
	Project       *domain.Project           `json:"project,omitempty"`
	Conversation  domain.ConversationDetail `json:"conversation"`
	ProviderID    string                    `json:"providerId"`
	Turns         []domain.AgentTurn        `json:"turns,omitempty"`
	Trace         []domain.TraceEvent       `json:"trace,omitempty"`
	Files         []sharedFile              `json:"files"`
}

func sharedHash(v any) string {
	b, _ := json.Marshal(v)
	h := sha256.Sum256(b)
	return hex.EncodeToString(h[:])
}
func (s *Server) sharedConversationRoutes(mux *http.ServeMux) {
	for _, prefix := range []string{"/api/v1/shared", "/api/v1/nodes/shared"} {
		mux.HandleFunc("GET "+prefix+"/catalog", s.sharedCatalog)
		mux.HandleFunc("POST "+prefix+"/conversations", s.sharedCreate)
		mux.HandleFunc("PUT "+prefix+"/conversations/{id}/settings", s.sharedSettings)
		mux.HandleFunc("POST "+prefix+"/conversations/{id}/operations", s.sharedOperation)
		mux.HandleFunc("PATCH "+prefix+"/conversations/{id}/metadata", s.sharedMetadata)
		mux.HandleFunc("GET "+prefix+"/conversations/{id}/approvals", s.sharedApprovals)
		mux.HandleFunc("POST "+prefix+"/conversations/{id}/approvals/{approval}", s.sharedApprovalDecision)
		mux.HandleFunc("GET "+prefix+"/conversations", s.sharedList)
		mux.HandleFunc("GET "+prefix+"/conversations/{id}/sync", s.sharedSync)
		mux.HandleFunc("POST "+prefix+"/conversations/{id}/messages", s.sharedSend)
		mux.HandleFunc("POST "+prefix+"/conversations/{id}/cancel", s.sharedCancel)
		mux.HandleFunc("GET "+prefix+"/conversations/{id}/files/{artifact}", s.sharedDownload)
	}
	mux.HandleFunc("POST /api/v1/shared/conversations/{id}/publish", s.sharedPublish)
	mux.HandleFunc("POST /api/v1/nodes/shared/create", s.sharedCreate)
	mux.HandleFunc("POST /api/v1/nodes/shared/import", s.sharedImport)
	mux.HandleFunc("POST /api/v1/nodes/shared/conversations/{id}/activate", s.sharedActivate)
	// Reuse the bounded, resumable artifact protocol with the authenticated device
	// principal. These paths do not grant provider-secret or administration access.
	mux.HandleFunc("POST /api/v1/nodes/shared/uploads", s.sharedUploadBegin)
	mux.HandleFunc("GET /api/v1/nodes/shared/uploads/{id}", s.artifactUploadStatus)
	mux.HandleFunc("PUT /api/v1/nodes/shared/uploads/{id}/chunks/{index}", s.artifactUploadChunk)
	mux.HandleFunc("POST /api/v1/nodes/shared/uploads/{id}/finalize", s.artifactUploadFinalize)
}
func (s *Server) sharedRemote(ctx context.Context, b deviceaccount.Binding, method, path string, input any) (*http.Response, error) {
	var body io.Reader
	headers := map[string]string{}
	if wire, ok := input.(sharedWire); ok {
		input = wire.Body
		headers = wire.Headers
	}
	if input != nil {
		if r, ok := input.(io.Reader); ok {
			body = r
		} else {
			data, err := json.Marshal(input)
			if err != nil {
				return nil, err
			}
			body = bytes.NewReader(data)
		}
	}
	req, err := http.NewRequestWithContext(ctx, method, b.ServerURL+"/api/v1/nodes/shared"+path, body)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Authorization", "Bearer "+b.Credential)
	req.Header.Set("Content-Type", "application/json")
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	client := s.sharedClient
	if client == nil {
		client = &http.Client{Timeout: 60 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return errors.New("cloud redirects are not allowed") }}
	}
	res, err := client.Do(req)
	if err != nil {
		return nil, fmt.Errorf("无法连接云端，消息没有切换到本地执行：%w", err)
	}
	if res.StatusCode < 200 || res.StatusCode >= 300 {
		defer res.Body.Close()
		var e struct {
			Error string `json:"error"`
		}
		_ = json.NewDecoder(io.LimitReader(res.Body, 1<<20)).Decode(&e)
		return nil, fmt.Errorf("云端返回 %d：%s", res.StatusCode, e.Error)
	}
	return res, nil
}
func (s *Server) sharedRemoteJSON(ctx context.Context, b deviceaccount.Binding, method, path string, input, out any) error {
	res, err := s.sharedRemote(ctx, b, method, path, input)
	if err != nil {
		return err
	}
	defer res.Body.Close()
	return json.NewDecoder(res.Body).Decode(out)
}
func (s *Server) mirrorBinding(record storage.SharedConversation) (deviceaccount.Binding, error) {
	if s.deviceAccount == nil {
		return deviceaccount.Binding{}, domain.ErrUnauthorized
	}
	b, err := s.deviceAccount.RemoteBinding()
	if err != nil {
		return b, err
	}
	if b.ServerURL != record.ServerURL || b.NodeID != record.NodeID {
		return b, fmt.Errorf("请登录此会话所属的服务器账户：%w", domain.ErrUnauthorized)
	}
	return b, nil
}
func (s *Server) sharedCatalog(w http.ResponseWriter, r *http.Request) {
	if s.deviceAccount != nil && !strings.HasPrefix(r.URL.Path, "/api/v1/nodes/") {
		b, err := s.deviceAccount.RemoteBinding()
		if err != nil {
			fail(w, err)
			return
		}
		var out []domain.Provider
		if err = s.sharedRemoteJSON(r.Context(), b, "GET", "/catalog", nil, &out); err != nil {
			fail(w, err)
			return
		}
		write(w, 200, out)
		return
	}
	items, err := s.providers.List(r.Context(), s.workspaceID)
	if err != nil {
		fail(w, err)
		return
	}
	out := make([]domain.Provider, 0)
	for _, p := range items {
		if p.Kind != storage.DeviceModelReferenceKind {
			out = append(out, p)
		}
	}
	write(w, 200, out)
}
func (s *Server) sharedList(w http.ResponseWriter, r *http.Request) {
	if s.deviceAccount != nil && !strings.HasPrefix(r.URL.Path, "/api/v1/nodes/") {
		b, err := s.deviceAccount.RemoteBinding()
		if err == nil {
			var remote []sharedSummary
			if err = s.sharedRemoteJSON(r.Context(), b, "GET", "/conversations", nil, &remote); err != nil {
				fail(w, err)
				return
			}
			g, err := s.evolution.Stable(r.Context(), s.workspaceID)
			if err != nil {
				fail(w, err)
				return
			}
			for _, v := range remote {
				if v.Role != "owner" || v.State == "awaiting_activation" {
					continue
				}
				c := v.Conversation
				c.UserID = s.workspaceID
				if err = s.store.EnsureSharedMirror(r.Context(), c, g, b.ServerURL, b.NodeID); err != nil {
					fail(w, err)
					return
				}
			}
		}
	}
	items, err := s.store.SharedConversations(r.Context(), s.workspaceID)
	if err != nil {
		fail(w, err)
		return
	}
	out := make([]sharedSummary, 0, len(items))
	for _, record := range items {
		c, e := s.store.Conversation(r.Context(), s.workspaceID, record.ConversationID)
		if e != nil {
			fail(w, e)
			return
		}
		out = append(out, sharedSummary{SharedConversation: record, Conversation: c.Conversation})
	}
	write(w, 200, out)
}

func sharedValidPath(raw string) bool {
	if raw == "" || strings.ContainsAny(raw, "\\\x00\r\n:") || strings.HasPrefix(raw, "/") {
		return false
	}
	for _, p := range strings.Split(raw, "/") {
		if p == "" || p == "." || p == ".." || p == ".git" {
			return false
		}
	}
	return true
}

// Inventory never follows links or publishes Git internals or other O workspaces.
// Unsupported entries fail visibly, rather than silently losing project input.
func (s *Server) sharedInventory(ctx context.Context, root, key string) ([]sharedFile, error) {
	info, err := os.Lstat(root)
	if err != nil {
		return nil, err
	}
	if !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
		return nil, fmt.Errorf("工作区根目录必须是普通目录：%w", domain.ErrInvalid)
	}
	out := make([]sharedFile, 0)
	err = filepath.WalkDir(root, func(path string, e os.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		if err := ctx.Err(); err != nil {
			return err
		}
		if path == root {
			return nil
		}
		rel, err := filepath.Rel(root, path)
		if err != nil {
			return err
		}
		rel = filepath.ToSlash(rel)
		if e.IsDir() {
			if e.Name() == ".git" || (strings.HasPrefix(e.Name(), ".o-") && e.Name() != ".o-task-inputs") {
				return filepath.SkipDir
			}
			return nil
		}
		if !sharedValidPath(rel) {
			return fmt.Errorf("不能同步此路径：%s", rel)
		}
		info, err := e.Info()
		if err != nil {
			return err
		}
		if !info.Mode().IsRegular() {
			return fmt.Errorf("不能自动同步符号链接或特殊文件：%s", rel)
		}
		f, err := os.Open(path)
		if err != nil {
			return err
		}
		h := sha256.New()
		size, err := io.Copy(h, f)
		if err != nil {
			f.Close()
			return err
		}
		digest := hex.EncodeToString(h.Sum(nil))
		if _, err = f.Seek(0, io.SeekStart); err != nil {
			f.Close()
			return err
		}
		a, err := s.artifacts.StoreFromReader(ctx, s.workspaceID, filepath.Base(path), "application/octet-stream", sharedHash([]string{key, rel, digest}), size, digest, f, time.Now().UTC())
		err = errors.Join(err, f.Close())
		if err != nil {
			return err
		}
		out = append(out, sharedFile{Path: rel, ArtifactID: a.ID, SHA256: a.SHA256, ByteSize: a.ByteSize, Mode: uint32(info.Mode().Perm())})
		return nil
	})
	sort.Slice(out, func(i, j int) bool { return out[i].Path < out[j].Path })
	return out, err
}
func (s *Server) sharedOwnerSnapshot(ctx context.Context, record storage.SharedConversation) (sharedSnapshot, error) {
	var v sharedSnapshot
	v.Files = make([]sharedFile, 0)
	var err error
	v.Conversation, err = s.store.Conversation(ctx, s.workspaceID, record.ConversationID)
	if err != nil {
		return v, err
	}
	liveTurns, err := s.store.AgentTurns(ctx, s.workspaceID, record.ConversationID)
	if err != nil {
		return v, err
	}
	v.Trace, err = s.store.TraceEvents(ctx, s.workspaceID, record.ConversationID)
	if err != nil {
		return v, err
	}
	v.Turns = make([]sharedTurn, 0, len(liveTurns))
	for _, turn := range liveTurns {
		v.Turns = append(v.Turns, sharedTurn{AgentTurn: turn})
	}
	if v.Trace == nil {
		v.Trace = make([]domain.TraceEvent, 0)
	}
	v.State = record.State
	if v.State != "awaiting_activation" {
		v.State = "ready"
		queued, e := s.store.QueuedAgentInputs(ctx, s.workspaceID, record.ConversationID)
		if e != nil {
			return v, e
		}
		if len(queued) > 0 {
			v.State = "running"
		}
		pending, e := s.store.SharedPendingSubmissions(ctx, s.workspaceID, record.ConversationID)
		if e != nil {
			return v, e
		}
		if pending > 0 {
			// Under the per-conversation operation lock there is no in-flight submit.
			// A NULL receipt proves StartAgentTurn/QueueAgentInput never committed.
			if e = s.store.ClearUnacceptedSharedSubmissions(ctx, s.workspaceID, record.ConversationID); e != nil {
				return v, e
			}
		}
		for _, turn := range v.Turns {
			switch turn.Status {
			case "running", "cancelling", "awaiting_approval":
				v.State = "running"
			case "needs_reconciliation":
				v.State = "needs_reconciliation"
			}
		}
	}
	if v.State == "ready" {
		v.Files, err = s.sharedInventory(ctx, record.Workdir, record.ConversationID)
		if err != nil {
			return v, err
		}
		// Do not acknowledge a snapshot assembled while another turn started/ended.
		after, err := s.store.AgentTurns(ctx, s.workspaceID, record.ConversationID)
		if err != nil {
			return v, err
		}
		if sharedHash(after) != sharedHash(liveTurns) {
			return v, domain.ErrConflict
		}
	} else {
		var previous sharedSnapshot
		if len(record.Snapshot) > 0 && string(record.Snapshot) != "{}" {
			if err := json.Unmarshal(record.Snapshot, &previous); err != nil {
				return v, err
			}
			v.Files = previous.Files
		}
	}
	// Preserve source diagnostics as an archive, never as replayable cloud checkpoints.
	if len(record.Transfer) > 0 {
		var archive sharedImport
		if err := json.Unmarshal(record.Transfer, &archive); err != nil {
			return v, err
		}
		prefix := make([]sharedTurn, 0, len(archive.Turns))
		for _, turn := range archive.Turns {
			turn.ContinuationAvailable = false
			if turn.Status == "incomplete" {
				turn.ContinuationUnavailableReason = "source_checkpoint_not_transferred"
			}
			prefix = append(prefix, sharedTurn{AgentTurn: turn, Archived: true})
		}
		v.Turns = append(prefix, v.Turns...)
		v.Trace = append(archive.Trace, v.Trace...)
	}
	v.Revision = sharedHash(v)
	encoded, err := json.Marshal(v)
	if err != nil {
		return v, err
	}
	record.Revision = v.Revision
	record.State = v.State
	record.Snapshot = encoded
	err = s.store.SaveSharedSnapshot(ctx, record)
	return v, err
}
func (s *Server) sharedSync(w http.ResponseWriter, r *http.Request) {
	unlock := s.lockSharedConversation(r.PathValue("id"))
	defer unlock()
	record, err := s.store.SharedConversation(r.Context(), s.workspaceID, r.PathValue("id"))
	if err != nil {
		fail(w, err)
		return
	}
	if record.Role == "owner" {
		v, err := s.sharedOwnerSnapshot(r.Context(), record)
		if err != nil {
			fail(w, err)
			return
		}
		write(w, 200, v)
		return
	}
	if record.Role == "mirror" && record.State == "preparing" && len(record.Transfer) == 0 {
		if err = s.store.AbortUnpublishedSharedTransfer(r.Context(), s.workspaceID, record.ConversationID); err != nil {
			fail(w, err)
			return
		}
		write(w, 409, map[string]string{"error": "此前上传未发到云端，已恢复本地会话；请重新选择在云端继续"})
		return
	}
	// Resume the same frozen transfer after a crash or an unknown import response.
	// Source execution remains fenced until this path confirms the cloud owner.
	if record.Role == "mirror" && record.Revision == "" && len(record.Transfer) > 0 {
		var frozen sharedImport
		if err = json.Unmarshal(record.Transfer, &frozen); err != nil {
			fail(w, err)
			return
		}
		body, e := json.Marshal(map[string]string{"providerId": frozen.ProviderID})
		if e != nil {
			fail(w, e)
			return
		}
		retry := r.Clone(r.Context())
		retry.Body = io.NopCloser(bytes.NewReader(body))
		buffer := &sharedResponseBuffer{header: make(http.Header)}
		s.sharedPublishOperation(buffer, retry)
		if buffer.status >= 200 && buffer.status < 300 {
			for k, v := range buffer.header {
				w.Header()[k] = v
			}
			w.WriteHeader(buffer.status)
			_, _ = w.Write(buffer.body.Bytes())
			return
		}
		if e = s.store.AbortUnpublishedSharedTransfer(context.WithoutCancel(r.Context()), s.workspaceID, record.ConversationID); e != nil {
			fail(w, e)
			return
		}
		// Preserve the visible failure; it is never an acknowledgement of synchronization.
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(buffer.status)
		_, _ = w.Write(buffer.body.Bytes())
		return
	}
	v, err := s.sharedMirrorSync(r.Context(), record)
	if err != nil {
		var cached sharedSnapshot
		if decodeErr := json.Unmarshal(record.Snapshot, &cached); decodeErr != nil {
			fail(w, errors.Join(err, decodeErr))
			return
		}
		cached.State = "sync_error"
		cached.Error = err.Error()
		encoded, encodeErr := json.Marshal(cached)
		if encodeErr != nil {
			fail(w, encodeErr)
			return
		}
		record.State = cached.State
		record.Snapshot = encoded
		if saveErr := s.store.SaveSharedSnapshot(r.Context(), record); saveErr != nil {
			fail(w, errors.Join(err, saveErr))
			return
		}
		write(w, 200, cached)
		return
	}
	write(w, 200, v)
}
func (s *Server) sharedMirrorSync(ctx context.Context, record storage.SharedConversation) (sharedSnapshot, error) {
	var v sharedSnapshot
	b, err := s.mirrorBinding(record)
	if err != nil {
		return v, err
	}
	if err = s.sharedRemoteJSON(ctx, b, "GET", "/conversations/"+url.PathEscape(record.ConversationID)+"/sync", nil, &v); err != nil {
		return v, err
	}
	if v.Conversation.ID != record.ConversationID || v.Revision == "" {
		return v, domain.ErrConflict
	}
	var cached sharedSnapshot
	if len(record.Snapshot) > 0 && string(record.Snapshot) != "{}" {
		if err := json.Unmarshal(record.Snapshot, &cached); err != nil {
			return v, err
		}
	}
	for i := range v.Files {
		v.Files[i].LocalArtifactID = ""
		for _, old := range cached.Files {
			if old.Path == v.Files[i].Path && old.SHA256 == v.Files[i].SHA256 {
				v.Files[i].LocalArtifactID = old.LocalArtifactID
			}
		}
	}
	if v.State == "ready" {
		for i := range v.Files {
			f := &v.Files[i]
			if !sharedValidPath(f.Path) || len(f.SHA256) != 64 || f.ByteSize < 0 {
				return v, domain.ErrInvalid
			}
			// StoreFromReader verifies the remote hash/size, durably commits it, and reads
			// it back. The next sync uses the immutable local manifest, avoiding a download.
			localKey := sharedHash([]string{record.ServerURL, record.ConversationID, f.Path, f.SHA256})
			for _, old := range cached.Files {
				if old.Path == f.Path && old.SHA256 == f.SHA256 && old.LocalArtifactID != "" {
					f.LocalArtifactID = ""
					a, file, e := s.artifacts.Open(ctx, s.workspaceID, old.LocalArtifactID)
					if e == nil {
						e = file.Close()
						if e != nil {
							return v, e
						}
						if a.SHA256 == f.SHA256 && a.ByteSize == f.ByteSize {
							f.LocalArtifactID = a.ID
						}
					}
				}
			}
			if f.LocalArtifactID != "" {
				continue
			}
			res, e := s.sharedRemote(ctx, b, "GET", "/conversations/"+url.PathEscape(record.ConversationID)+"/files/"+url.PathEscape(f.ArtifactID), nil)
			if e != nil {
				return v, e
			}
			a, e := s.cacheSharedDownload(ctx, *f, localKey, res.Body)
			e = errors.Join(e, res.Body.Close())
			if e != nil {
				return v, e
			}
			f.LocalArtifactID = a.ID
		}
		// Cloud may have advanced during downloads. Never acknowledge an old revision.
		var latest sharedSnapshot
		if err = s.sharedRemoteJSON(ctx, b, "GET", "/conversations/"+url.PathEscape(record.ConversationID)+"/sync", nil, &latest); err != nil {
			return v, err
		}
		if latest.Revision != v.Revision {
			return v, fmt.Errorf("云端进度已更新，正在重新同步：%w", domain.ErrConflict)
		}
	}
	local, err := s.store.Conversation(ctx, s.workspaceID, record.ConversationID)
	if err != nil {
		return v, err
	}
	v.Conversation.ProjectID = local.ProjectID
	encoded, err := json.Marshal(v)
	if err != nil {
		return v, err
	}
	record.Snapshot = encoded
	record.Revision = v.Revision
	record.State = v.State
	if err = s.store.SaveSharedSnapshot(ctx, record); err != nil {
		return v, err
	}
	return v, nil
}

type sharedWire struct {
	Body    any
	Headers map[string]string
}

func (s *Server) sharedUploadArtifact(ctx context.Context, b deviceaccount.Binding, a storage.Artifact) (storage.Artifact, error) {
	var begun struct {
		Upload storage.ArtifactUpload `json:"upload"`
	}
	err := s.sharedRemoteJSON(ctx, b, "POST", "/uploads", sharedWire{Body: map[string]any{"fileName": a.FileName, "mediaType": a.MediaType, "expectedSize": a.ByteSize, "expectedSha256": a.SHA256}, Headers: map[string]string{"Idempotency-Key": sharedHash([]string{a.FileName, a.SHA256})}}, &begun)
	if err != nil {
		return storage.Artifact{}, err
	}
	u := begun.Upload
	if u.ExpectedSize != a.ByteSize || u.ExpectedSHA256 != a.SHA256 || u.ChunkSize <= 0 || u.ChunkSize > artifactstore.ChunkSize {
		return storage.Artifact{}, domain.ErrConflict
	}
	if u.Status != "complete" {
		_, file, err := s.artifacts.Open(ctx, s.workspaceID, a.ID)
		if err != nil {
			return storage.Artifact{}, err
		}
		defer file.Close()
		for offset := int64(0); offset < u.ChunkCount; offset += 100 {
			var page struct {
				Chunks []storage.ArtifactChunk `json:"chunks"`
			}
			if err = s.sharedRemoteJSON(ctx, b, "GET", fmt.Sprintf("/uploads/%s?chunkOffset=%d&chunkLimit=100", u.ID, offset), nil, &page); err != nil {
				return storage.Artifact{}, err
			}
			known := make(map[int64]storage.ArtifactChunk)
			for _, chunk := range page.Chunks {
				known[chunk.Index] = chunk
			}
			for i := offset; i < u.ChunkCount && i < offset+100; i++ {
				size := u.ChunkSize
				if i == u.ChunkCount-1 {
					size = a.ByteSize - i*u.ChunkSize
				}
				buf := make([]byte, size)
				if _, err = file.ReadAt(buf, i*u.ChunkSize); err != nil {
					return storage.Artifact{}, err
				}
				digest := sha256.Sum256(buf)
				hash := hex.EncodeToString(digest[:])
				if old, ok := known[i]; ok && old.SHA256 == hash && old.ByteSize == size {
					continue
				}
				var chunk storage.ArtifactChunk
				if err = s.sharedRemoteJSON(ctx, b, "PUT", fmt.Sprintf("/uploads/%s/chunks/%d", u.ID, i), sharedWire{Body: bytes.NewReader(buf), Headers: map[string]string{"Content-Type": "application/octet-stream", "X-Chunk-SHA256": hash}}, &chunk); err != nil {
					return storage.Artifact{}, err
				}
				if chunk.SHA256 != hash || chunk.ByteSize != size {
					return storage.Artifact{}, domain.ErrConflict
				}
			}
		}
	}
	var remote storage.Artifact
	if err = s.sharedRemoteJSON(ctx, b, "POST", "/uploads/"+u.ID+"/finalize", map[string]any{}, &remote); err != nil {
		return remote, err
	}
	if remote.SHA256 != a.SHA256 || remote.ByteSize != a.ByteSize {
		return remote, domain.ErrConflict
	}
	return remote, nil
}
func (s *Server) sharedUploadBegin(w http.ResponseWriter, r *http.Request) {
	var in struct {
		FileName       string `json:"fileName"`
		MediaType      string `json:"mediaType"`
		ExpectedSize   int64  `json:"expectedSize"`
		ExpectedSHA256 string `json:"expectedSha256"`
	}
	if !decode(w, r, &in) {
		return
	}
	u, _, err := s.artifacts.Begin(r.Context(), s.workspaceID, artifactstore.BeginRequest{FileName: in.FileName, MediaType: in.MediaType, ExpectedSize: in.ExpectedSize, ExpectedSHA256: in.ExpectedSHA256, IdempotencyKey: r.Header.Get("Idempotency-Key")}, time.Now().UTC())
	if err != nil {
		fail(w, err)
		return
	}
	write(w, 200, map[string]any{"upload": u})
}
func (s *Server) sharedPublishOperation(w http.ResponseWriter, r *http.Request) {
	var input struct {
		ProviderID string `json:"providerId"`
	}
	if !decode(w, r, &input) {
		return
	}
	if input.ProviderID == "" {
		fail(w, domain.ErrInvalid)
		return
	}
	if s.deviceAccount == nil && s.authBootstrapToken != "" {
		c, e := s.store.Conversation(r.Context(), s.workspaceID, r.PathValue("id"))
		if e != nil {
			fail(w, e)
			return
		}
		root := s.agent.WorkspaceRoot()
		if c.ProjectID != "" {
			p, e := s.store.Project(r.Context(), s.workspaceID, c.ProjectID)
			if e != nil {
				fail(w, e)
				return
			}
			if p.Workdir != "" {
				root = p.Workdir
			}
		}
		if e = s.store.AdoptCloudConversation(r.Context(), s.workspaceID, c.ID, root, input.ProviderID); e != nil {
			fail(w, e)
			return
		}
		record, e := s.store.SharedConversation(r.Context(), s.workspaceID, c.ID)
		if e != nil {
			fail(w, e)
			return
		}
		v, e := s.sharedOwnerSnapshot(r.Context(), record)
		if e != nil {
			fail(w, e)
			return
		}
		write(w, 200, v)
		return
	}
	if s.deviceAccount == nil || s.artifacts == nil {
		write(w, 503, map[string]string{"error": "请在本地登录云端账户后同步会话"})
		return
	}
	b, err := s.deviceAccount.RemoteBinding()
	if err != nil {
		fail(w, err)
		return
	}
	var catalog []domain.Provider
	if err = s.sharedRemoteJSON(r.Context(), b, "GET", "/catalog", nil, &catalog); err != nil {
		fail(w, err)
		return
	}
	found := false
	for _, p := range catalog {
		if p.ID == input.ProviderID {
			found = true
		}
	}
	if !found {
		write(w, 409, map[string]string{"error": "云端不存在所选模型，请选择云端模型"})
		return
	}
	record, err := s.store.BeginSharedTransfer(r.Context(), s.workspaceID, r.PathValue("id"), b.ServerURL, b.NodeID)
	if err != nil {
		fail(w, err)
		return
	}

	if record.State == "ready" || record.State == "running" {
		v, err := s.sharedMirrorSync(r.Context(), record)
		if err != nil {
			fail(w, err)
			return
		}
		write(w, 200, v)
		return
	}
	var frozen sharedImport
	if len(record.Transfer) == 0 {
		frozen.Conversation, err = s.store.Conversation(r.Context(), s.workspaceID, record.ConversationID)
		if err != nil {
			fail(w, err)
			return
		}
		frozen.ProviderID = input.ProviderID
		frozen.Turns, err = s.store.AgentTurns(r.Context(), s.workspaceID, record.ConversationID)
		if err != nil {
			fail(w, err)
			return
		}
		frozen.Trace, err = s.store.TraceEvents(r.Context(), s.workspaceID, record.ConversationID)
		if err != nil {
			fail(w, err)
			return
		}
		root, e := s.agent.ExportConversationWorkspace(r.Context(), s.workspaceID, record.ConversationID)
		if e != nil {
			fail(w, e)
			return
		}
		frozen.SourceWorkdir = root
		if frozen.Conversation.ProjectID != "" {
			p, e := s.store.Project(r.Context(), s.workspaceID, frozen.Conversation.ProjectID)
			if e != nil {
				fail(w, e)
				return
			}
			p.Workdir = ""
			frozen.Project = &p
		}
		frozen.Files, err = s.sharedInventory(r.Context(), root, "input:"+record.ConversationID)
		if err != nil {
			fail(w, err)
			return
		}
		record.Transfer, err = json.Marshal(frozen)
		if err != nil {
			fail(w, err)
			return
		}
		if err = s.store.FreezeSharedTransfer(r.Context(), record); err != nil {
			fail(w, err)
			return
		}
	} else if err = json.Unmarshal(record.Transfer, &frozen); err != nil {
		fail(w, err)
		return
	}
	if frozen.ProviderID != input.ProviderID {
		write(w, 409, map[string]string{"error": "会话正在使用此前选择的云端模型同步，请保持该模型重试"})
		return
	}
	for i := range frozen.Files {
		f := &frozen.Files[i]
		a, e := s.store.Artifact(r.Context(), s.workspaceID, f.ArtifactID)
		if e != nil {
			fail(w, e)
			return
		}
		remote, e := s.sharedUploadArtifact(r.Context(), b, a)
		if e != nil {
			fail(w, e)
			return
		}
		f.ArtifactID = remote.ID
	}
	encodedImport, err := json.Marshal(frozen)
	if err != nil {
		fail(w, err)
		return
	}
	importDigest := sha256.Sum256(encodedImport)
	contextArtifact, err := s.artifacts.StoreFromReader(r.Context(), s.workspaceID, "conversation-context.json", "application/json", sharedHash([]string{"context", record.ConversationID, hex.EncodeToString(importDigest[:])}), int64(len(encodedImport)), hex.EncodeToString(importDigest[:]), bytes.NewReader(encodedImport), time.Now().UTC())
	if err != nil {
		fail(w, err)
		return
	}
	remoteContext, err := s.sharedUploadArtifact(r.Context(), b, contextArtifact)
	if err != nil {
		fail(w, err)
		return
	}
	if err = s.store.MarkSharedPublishing(r.Context(), s.workspaceID, record.ConversationID); err != nil {
		fail(w, err)
		return
	}
	var imported sharedSnapshot
	if err = s.sharedRemoteJSON(r.Context(), b, "POST", "/import", map[string]any{"artifactId": remoteContext.ID, "sha256": remoteContext.SHA256, "byteSize": remoteContext.ByteSize}, &imported); err != nil {
		fail(w, err)
		return
	}
	if imported.Conversation.ID != record.ConversationID {
		fail(w, domain.ErrConflict)
		return
	}
	// The mirror fence is already durable. Only now may the cloud enable execution.
	var activated sharedSnapshot
	if err = s.sharedRemoteJSON(r.Context(), b, "POST", "/conversations/"+url.PathEscape(record.ConversationID)+"/activate", map[string]any{}, &activated); err != nil {
		fail(w, err)
		return
	}
	v, err := s.sharedMirrorSync(r.Context(), record)
	if err != nil {
		fail(w, err)
		return
	}
	write(w, 200, v)
}
func (s *Server) sharedImport(w http.ResponseWriter, r *http.Request) {
	unlock := s.lockSharedConversation(r.PathValue("id"))
	defer unlock()
	nodeID, _ := r.Context().Value(executionNodeContextKey{}).(string)
	if nodeID == "" || s.artifacts == nil {
		fail(w, domain.ErrUnauthorized)
		return
	}
	var ref struct {
		ArtifactID string `json:"artifactId"`
		SHA256     string `json:"sha256"`
		ByteSize   int64  `json:"byteSize"`
	}
	if !decode(w, r, &ref) {
		return
	}
	a, f, err := s.artifacts.Open(r.Context(), s.workspaceID, ref.ArtifactID)
	if err != nil {
		fail(w, err)
		return
	}
	defer f.Close()
	if a.SHA256 != ref.SHA256 || a.ByteSize != ref.ByteSize {
		fail(w, domain.ErrConflict)
		return
	}
	var in sharedImport
	if err = json.NewDecoder(f).Decode(&in); err != nil {
		fail(w, err)
		return
	}
	if in.Conversation.ID == "" || in.ProviderID == "" || !in.Conversation.PermissionProfile.Valid() {
		fail(w, domain.ErrInvalid)
		return
	}
	p, _, _, err := s.store.ProviderSecret(r.Context(), s.workspaceID, in.ProviderID)
	if err != nil {
		fail(w, err)
		return
	}
	if p.Kind == storage.DeviceModelReferenceKind {
		fail(w, domain.ErrInvalid)
		return
	}
	digest := sharedHash(in)
	existing, err := s.store.SharedConversation(r.Context(), s.workspaceID, in.Conversation.ID)
	if err == nil {
		if existing.Role != "owner" || existing.NodeID != nodeID || existing.ImportHash != digest {
			fail(w, domain.ErrConflict)
			return
		}
		v, e := s.sharedOwnerSnapshot(r.Context(), existing)
		if e != nil {
			fail(w, e)
			return
		}
		write(w, 200, v)
		return
	}
	if !errors.Is(err, domain.ErrNotFound) {
		fail(w, err)
		return
	}
	workdir, err := s.materializeSharedImport(r.Context(), in.Conversation.ID, digest, in.Files)
	if err != nil {
		fail(w, err)
		return
	}
	generation, err := s.evolution.Stable(r.Context(), s.workspaceID)
	if err != nil {
		fail(w, err)
		return
	}
	c := in.Conversation
	c.UserID = s.workspaceID
	c.ProviderID = in.ProviderID
	c.ProjectID = ""
	c.ParentConversationID = ""
	c.BranchFromMessageID = ""
	c.ExecutionPaused = true
	archiveJSON, err := json.Marshal(in)
	if err != nil {
		fail(w, err)
		return
	}
	if err = s.store.ImportSharedConversation(r.Context(), c, generation, nodeID, workdir, digest, archiveJSON); err != nil {
		fail(w, err)
		return
	}
	record, err := s.store.SharedConversation(r.Context(), s.workspaceID, c.ID)
	if err != nil {
		fail(w, err)
		return
	}
	v, err := s.sharedOwnerSnapshot(r.Context(), record)
	if err != nil {
		fail(w, err)
		return
	}
	write(w, 201, v)
}
func (s *Server) materializeSharedImport(ctx context.Context, id, digest string, files []sharedFile) (string, error) {
	root := filepath.Join(s.agent.WorkspaceRoot(), ".o-shared")
	key := sharedHash([]string{id, digest})
	workdir := filepath.Join(root, key)
	for _, dir := range []string{root, workdir} {
		if err := os.MkdirAll(dir, 0700); err != nil {
			return "", err
		}
		info, err := os.Lstat(dir)
		if err != nil || !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
			return "", errors.Join(domain.ErrConflict, err)
		}
	}
	seen := map[string]bool{}
	for _, v := range files {
		if !sharedValidPath(v.Path) || seen[strings.ToLower(v.Path)] || v.ByteSize < 0 {
			return "", domain.ErrInvalid
		}
		seen[strings.ToLower(v.Path)] = true
		parent := workdir
		parts := strings.Split(v.Path, "/")
		for _, part := range parts[:len(parts)-1] {
			parent = filepath.Join(parent, part)
			if err := os.Mkdir(parent, 0700); err != nil && !errors.Is(err, os.ErrExist) {
				return "", err
			}
			info, err := os.Lstat(parent)
			if err != nil || !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
				return "", domain.ErrConflict
			}
		}
		a, source, err := s.artifacts.Open(ctx, s.workspaceID, v.ArtifactID)
		if err != nil {
			return "", err
		}
		if a.SHA256 != v.SHA256 || a.ByteSize != v.ByteSize {
			source.Close()
			return "", domain.ErrConflict
		}
		target := filepath.Join(parent, parts[len(parts)-1])
		info, statErr := os.Lstat(target)
		if statErr == nil {
			if !info.Mode().IsRegular() {
				source.Close()
				return "", domain.ErrConflict
			}
			old, e := os.Open(target)
			if e != nil {
				source.Close()
				return "", e
			}
			h := sha256.New()
			size, e := io.Copy(h, old)
			e = errors.Join(e, old.Close(), source.Close())
			if e != nil {
				return "", e
			}
			if hex.EncodeToString(h.Sum(nil)) != v.SHA256 || size != v.ByteSize {
				return "", domain.ErrConflict
			}
			continue
		}
		if !errors.Is(statErr, os.ErrNotExist) {
			source.Close()
			return "", statErr
		}
		temp, err := os.CreateTemp(parent, ".sync-")
		if err != nil {
			source.Close()
			return "", err
		}
		name := temp.Name()
		h := sha256.New()
		size, err := io.Copy(io.MultiWriter(temp, h), source)
		err = errors.Join(err, source.Close(), temp.Sync(), temp.Close())
		if err != nil {
			return "", errors.Join(err, os.Remove(name))
		}
		if size != v.ByteSize || hex.EncodeToString(h.Sum(nil)) != v.SHA256 {
			return "", errors.Join(domain.ErrConflict, os.Remove(name))
		}
		if err = os.Chmod(name, os.FileMode(v.Mode)&0777); err != nil {
			return "", errors.Join(err, os.Remove(name))
		}
		if err = os.Rename(name, target); err != nil {
			return "", errors.Join(err, os.Remove(name))
		}
	}
	return workdir, nil
}
func (s *Server) sharedActivate(w http.ResponseWriter, r *http.Request) {
	unlock := s.lockSharedConversation(r.PathValue("id"))
	defer unlock()
	node, _ := r.Context().Value(executionNodeContextKey{}).(string)
	if err := s.store.ActivateSharedConversation(r.Context(), s.workspaceID, r.PathValue("id"), node); err != nil {
		fail(w, err)
		return
	}
	record, err := s.store.SharedConversation(r.Context(), s.workspaceID, r.PathValue("id"))
	if err != nil {
		fail(w, err)
		return
	}
	v, err := s.sharedOwnerSnapshot(r.Context(), record)
	if err != nil {
		fail(w, err)
		return
	}
	write(w, 200, v)
}
func (s *Server) sharedDownload(w http.ResponseWriter, r *http.Request) {
	record, err := s.store.SharedConversation(r.Context(), s.workspaceID, r.PathValue("id"))
	if err != nil {
		fail(w, err)
		return
	}
	var snapshot sharedSnapshot
	if err = json.Unmarshal(record.Snapshot, &snapshot); err != nil {
		fail(w, err)
		return
	}
	var file *sharedFile
	for i := range snapshot.Files {
		if snapshot.Files[i].ArtifactID == r.PathValue("artifact") {
			file = &snapshot.Files[i]
			break
		}
	}
	if file == nil {
		fail(w, domain.ErrNotFound)
		return
	}
	id := file.ArtifactID
	if record.Role == "mirror" {
		id = file.LocalArtifactID
		if id == "" {
			write(w, 409, map[string]string{"error": "产物尚未同步到本地"})
			return
		}
	}
	a, f, err := s.artifacts.Open(r.Context(), s.workspaceID, id)
	if err != nil {
		fail(w, err)
		return
	}
	defer f.Close()
	if a.SHA256 != file.SHA256 || a.ByteSize != file.ByteSize {
		fail(w, domain.ErrConflict)
		return
	}
	w.Header().Set("Content-Type", "application/octet-stream")
	w.Header().Set("Content-Disposition", "attachment; filename*=UTF-8''"+url.PathEscape(filepath.Base(file.Path)))
	w.Header().Set("Cache-Control", "private, no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	http.ServeContent(w, r, a.FileName, a.CreatedAt, f)
}

func (s *Server) sharedSend(w http.ResponseWriter, r *http.Request) {
	unlock := s.lockSharedConversation(r.PathValue("id"))
	defer unlock()
	var in struct {
		Content     string   `json:"content"`
		Revision    string   `json:"revision"`
		ArtifactIDs []string `json:"artifactIds,omitempty"`
	}
	if !decode(w, r, &in) {
		return
	}
	key := strings.TrimSpace(r.Header.Get("Idempotency-Key"))
	if key == "" || len(key) > 128 || in.Revision == "" || strings.TrimSpace(in.Content) == "" {
		fail(w, domain.ErrInvalid)
		return
	}
	record, err := s.store.SharedConversation(r.Context(), s.workspaceID, r.PathValue("id"))
	if err != nil {
		fail(w, err)
		return
	}
	if record.Role == "mirror" {
		localDigest := sharedHash([]any{in.Content, in.ArtifactIDs})
		prior, localReceipt, lookupErr := s.store.SharedSubmission(r.Context(), s.workspaceID, record.ConversationID, key)
		if lookupErr == nil {
			if prior != localDigest {
				fail(w, domain.ErrConflict)
				return
			}
			if len(localReceipt) > 0 {
				w.Header().Set("Content-Type", "application/json")
				w.WriteHeader(202)
				_, _ = w.Write(localReceipt)
				return
			}
		}
		if lookupErr != nil && !errors.Is(lookupErr, domain.ErrNotFound) {
			fail(w, lookupErr)
			return
		}
		if record.State != "ready" || record.Revision != in.Revision {
			write(w, 409, map[string]string{"error": "本地会话与产物尚未同步完成，消息未发送"})
			return
		}
		b, err := s.mirrorBinding(record)
		if err != nil {
			fail(w, err)
			return
		}
		if errors.Is(lookupErr, domain.ErrNotFound) {
			if err = s.store.BeginSharedSubmission(r.Context(), s.workspaceID, record.ConversationID, key, localDigest); err != nil {
				fail(w, err)
				return
			}
		}
		for i, id := range in.ArtifactIDs {
			a, e := s.store.Artifact(r.Context(), s.workspaceID, id)
			if e != nil {
				fail(w, e)
				return
			}
			remote, e := s.sharedUploadArtifact(r.Context(), b, a)
			if e != nil {
				fail(w, e)
				return
			}
			in.ArtifactIDs[i] = remote.ID
		}
		record.State = "syncing"
		if err = s.store.SaveSharedSnapshot(r.Context(), record); err != nil {
			fail(w, err)
			return
		}
		var receipt domain.TurnReceipt
		if err = s.sharedRemoteJSON(r.Context(), b, "POST", "/conversations/"+url.PathEscape(record.ConversationID)+"/messages", sharedWire{Body: in, Headers: map[string]string{"Idempotency-Key": key}}, &receipt); err != nil {
			fail(w, err)
			return
		}
		encoded, e := json.Marshal(receipt)
		if e != nil {
			fail(w, e)
			return
		}
		if e = s.store.CompleteSharedSubmission(r.Context(), s.workspaceID, record.ConversationID, key, encoded); e != nil {
			fail(w, e)
			return
		}
		write(w, 202, receipt)
		return
	}
	digest := sharedHash([]any{in.Content, in.ArtifactIDs})
	prior, receipt, err := s.store.SharedSubmission(r.Context(), s.workspaceID, record.ConversationID, key)
	if err == nil {
		if prior != digest {
			fail(w, domain.ErrConflict)
			return
		}
		if len(receipt) > 0 {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(202)
			_, _ = w.Write(receipt)
			return
		}
		if err = s.store.AbortUnacceptedSharedSubmission(r.Context(), s.workspaceID, record.ConversationID, key); err != nil {
			fail(w, err)
			return
		}
		err = domain.ErrNotFound
	}
	if !errors.Is(err, domain.ErrNotFound) {
		fail(w, err)
		return
	}
	v, err := s.sharedOwnerSnapshot(r.Context(), record)
	if err != nil {
		fail(w, err)
		return
	}
	pending, err := s.store.SharedPendingSubmissions(r.Context(), s.workspaceID, record.ConversationID)
	if err != nil {
		fail(w, err)
		return
	}
	if v.State != "ready" || v.Revision != in.Revision || pending != 0 {
		write(w, 409, map[string]string{"error": "云端状态已更新或仍在执行，请先同步最新会话再发送"})
		return
	}
	if _, _, _, err := s.store.ProviderSecret(r.Context(), s.workspaceID, v.Conversation.ProviderID); err != nil {
		fail(w, err)
		return
	}
	content, err := s.agent.PrepareConversationInputs(r.Context(), s.workspaceID, record.ConversationID, in.Content, in.ArtifactIDs)
	if err != nil {
		fail(w, err)
		return
	}
	if err = s.store.BeginSharedSubmission(r.Context(), s.workspaceID, record.ConversationID, key, digest); err != nil {
		fail(w, err)
		return
	}
	result, err := s.agent.SubmitShared(s.workspaceID, record.ConversationID, content, key)
	if err != nil {
		_, accepted, readErr := s.store.SharedSubmission(r.Context(), s.workspaceID, record.ConversationID, key)
		if readErr != nil {
			fail(w, errors.Join(err, readErr))
			return
		}
		if len(accepted) > 0 {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(202)
			_, _ = w.Write(accepted)
			return
		}
		if abortErr := s.store.AbortUnacceptedSharedSubmission(context.WithoutCancel(r.Context()), s.workspaceID, record.ConversationID, key); abortErr != nil {
			fail(w, errors.Join(err, abortErr))
			return
		}
		fail(w, err)
		return
	}
	if result.ConversationID != record.ConversationID || result.TurnID == "" && result.Status != "queued" {
		fail(w, domain.ErrConflict)
		return
	}
	if result.TurnID != "" {
		turn, e := s.store.AgentTurn(r.Context(), s.workspaceID, result.TurnID)
		if e != nil {
			fail(w, e)
			return
		}
		if turn.ConversationID != record.ConversationID {
			fail(w, domain.ErrConflict)
			return
		}
	}
	data, err := json.Marshal(result)
	if err != nil {
		fail(w, err)
		return
	}
	if err = s.store.CompleteSharedSubmission(r.Context(), s.workspaceID, record.ConversationID, key, data); err != nil {
		fail(w, err)
		return
	}
	write(w, 202, result)
}
func (s *Server) sharedCancel(w http.ResponseWriter, r *http.Request) {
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
		var receipt domain.ConversationCancelReceipt
		if e = s.sharedRemoteJSON(r.Context(), b, "POST", "/conversations/"+url.PathEscape(record.ConversationID)+"/cancel", map[string]any{}, &receipt); e != nil {
			fail(w, e)
			return
		}
		write(w, 200, receipt)
		return
	}
	receipt, err := s.agent.CancelConversation(r.Context(), s.workspaceID, record.ConversationID, "user_requested")
	if err != nil {
		fail(w, err)
		return
	}
	write(w, 200, receipt)
}
func (s *Server) sharedExecutionGuard(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		parts := strings.Split(strings.Trim(r.URL.Path, "/"), "/")
		id := ""
		suffix := ""
		for i, p := range parts {
			if p == "conversations" && i+1 < len(parts) {
				id = parts[i+1]
				suffix = strings.Join(parts[i+2:], "/")
				break
			}
		}
		if id == "" {
			for i, p := range parts {
				if p == "turns" && i+1 < len(parts) {
					turn, e := s.store.AgentTurn(r.Context(), s.workspaceID, parts[i+1])
					if e == nil {
						id = turn.ConversationID
					}
					break
				}
			}
		}
		if id == "" || strings.Contains(r.URL.Path, "/shared/") {
			next.ServeHTTP(w, r)
			return
		}
		record, err := s.store.SharedConversation(r.Context(), s.workspaceID, id)
		if errors.Is(err, domain.ErrNotFound) {
			next.ServeHTTP(w, r)
			return
		}
		if err != nil {
			fail(w, err)
			return
		}
		if r.Method != "GET" {
			if (r.Method == "PATCH" || r.Method == "PUT") && suffix == "" && strings.HasPrefix(r.URL.Path, "/api/v1/conversations/") {
				r.SetPathValue("id", id)
				s.sharedMetadata(w, r)
				return
			}
			if r.Method == "DELETE" && suffix == "" || strings.Contains(r.URL.Path, "/recovery/conversations/") && suffix == "restore" {
				// Delete/restore is a persisted view action for each computer; it never changes execution ownership.
				next.ServeHTTP(w, r)
				return
			}
			write(w, 409, map[string]string{"error": "此会话由云端统一执行，请使用同步会话接口；不能在本地另起执行"})
			return
		}
		if record.Role == "mirror" {
			var v sharedSnapshot
			if e := json.Unmarshal(record.Snapshot, &v); e != nil {
				fail(w, e)
				return
			}
			switch suffix {
			case "":
				if v.Conversation.ID == "" {
					next.ServeHTTP(w, r)
					return
				}
				write(w, 200, v.Conversation)
				return
			case "trace":
				write(w, 200, v.Trace)
				return
			case "turns":
				write(w, 200, v.Turns)
				return
			case "inbox":
				write(w, 200, []any{})
				return
			}
		}
		next.ServeHTTP(w, r)
	})
}

type sharedSummary struct {
	storage.SharedConversation
	Conversation domain.Conversation `json:"conversation"`
}

func (s *Server) sharedCreate(w http.ResponseWriter, r *http.Request) {
	unlock := s.lockSharedConversation(r.PathValue("id"))
	defer unlock()
	var in struct {
		ProviderID        string                   `json:"providerId"`
		Title             string                   `json:"title"`
		PermissionProfile domain.PermissionProfile `json:"permissionProfile"`
	}
	if !decode(w, r, &in) {
		return
	}
	if in.PermissionProfile == "" {
		in.PermissionProfile = domain.DefaultPermissionProfile()
	}
	if !in.PermissionProfile.Valid() || in.ProviderID == "" {
		fail(w, domain.ErrInvalid)
		return
	}
	key := r.Header.Get("Idempotency-Key")
	if key == "" {
		fail(w, domain.ErrInvalid)
		return
	}
	if s.deviceAccount != nil && !strings.HasPrefix(r.URL.Path, "/api/v1/nodes/") {
		b, err := s.deviceAccount.RemoteBinding()
		if err != nil {
			fail(w, err)
			return
		}
		var v sharedSnapshot
		if err = s.sharedRemoteJSON(r.Context(), b, "POST", "/create", sharedWire{Body: in, Headers: map[string]string{"Idempotency-Key": key}}, &v); err != nil {
			fail(w, err)
			return
		}
		g, err := s.evolution.Stable(r.Context(), s.workspaceID)
		if err != nil {
			fail(w, err)
			return
		}
		c := v.Conversation.Conversation
		c.UserID = s.workspaceID
		if err = s.store.EnsureSharedMirror(r.Context(), c, g, b.ServerURL, b.NodeID); err != nil {
			fail(w, err)
			return
		}
		record, err := s.store.SharedConversation(r.Context(), s.workspaceID, c.ID)
		if err != nil {
			fail(w, err)
			return
		}
		v, err = s.sharedMirrorSync(r.Context(), record)
		if err != nil {
			fail(w, err)
			return
		}
		write(w, 201, v)
		return
	}
	node, _ := r.Context().Value(executionNodeContextKey{}).(string)
	if node == "" {
		node = "web"
	}
	conversationID := "run_shared_" + sharedHash([]string{s.workspaceID, node, key})[:32]
	prior, err := s.store.SharedConversation(r.Context(), s.workspaceID, conversationID)
	if err == nil {
		if prior.ImportHash != sharedHash([]string{conversationID, in.ProviderID, string(in.PermissionProfile)}) {
			fail(w, domain.ErrConflict)
			return
		}
		v, e := s.sharedOwnerSnapshot(r.Context(), prior)
		if e != nil {
			fail(w, e)
			return
		}
		write(w, 200, v)
		return
	}
	if !errors.Is(err, domain.ErrNotFound) {
		fail(w, err)
		return
	}
	p, _, _, err := s.store.ProviderSecret(r.Context(), s.workspaceID, in.ProviderID)
	if err != nil {
		fail(w, err)
		return
	}
	if p.Kind == storage.DeviceModelReferenceKind {
		fail(w, domain.ErrInvalid)
		return
	}
	now := time.Now().UTC()
	title := strings.TrimSpace(in.Title)
	if title == "" {
		title = "新对话"
	}
	c := domain.ConversationDetail{Conversation: domain.Conversation{ID: conversationID, UserID: s.workspaceID, Title: title, ProviderID: in.ProviderID, PermissionProfile: in.PermissionProfile, CreatedAt: now, UpdatedAt: now}, Messages: make([]domain.Message, 0)}
	g, err := s.evolution.Stable(r.Context(), s.workspaceID)
	if err != nil {
		fail(w, err)
		return
	}
	digest := sharedHash([]string{conversationID, in.ProviderID, string(in.PermissionProfile)})
	workdir, err := s.materializeSharedImport(r.Context(), conversationID, digest, nil)
	if err != nil {
		fail(w, err)
		return
	}
	if err = s.store.ImportSharedConversation(r.Context(), c, g, node, workdir, digest, nil); err != nil {
		fail(w, err)
		return
	}
	if err = s.store.ActivateSharedConversation(r.Context(), s.workspaceID, conversationID, node); err != nil {
		fail(w, err)
		return
	}
	record, err := s.store.SharedConversation(r.Context(), s.workspaceID, conversationID)
	if err != nil {
		fail(w, err)
		return
	}
	v, err := s.sharedOwnerSnapshot(r.Context(), record)
	if err != nil {
		fail(w, err)
		return
	}
	write(w, 201, v)
}
func (s *Server) sharedSettings(w http.ResponseWriter, r *http.Request) {
	unlock := s.lockSharedConversation(r.PathValue("id"))
	defer unlock()
	var in struct {
		Revision   string                   `json:"revision"`
		ProviderID string                   `json:"providerId,omitempty"`
		Profile    domain.PermissionProfile `json:"profile,omitempty"`
	}
	if !decode(w, r, &in) {
		return
	}
	if in.Revision == "" || (in.ProviderID == "") == (in.Profile == "") {
		fail(w, domain.ErrInvalid)
		return
	}
	record, err := s.store.SharedConversation(r.Context(), s.workspaceID, r.PathValue("id"))
	if err != nil {
		fail(w, err)
		return
	}
	if record.Role == "mirror" {
		if record.State != "ready" || record.Revision != in.Revision {
			fail(w, domain.ErrConflict)
			return
		}
		b, e := s.mirrorBinding(record)
		if e != nil {
			fail(w, e)
			return
		}
		var remote sharedSnapshot
		if e = s.sharedRemoteJSON(r.Context(), b, "PUT", "/conversations/"+url.PathEscape(record.ConversationID)+"/settings", in, &remote); e != nil {
			fail(w, e)
			return
		}
		v, e := s.sharedMirrorSync(r.Context(), record)
		if e != nil {
			fail(w, e)
			return
		}
		write(w, 200, v)
		return
	}
	v, err := s.sharedOwnerSnapshot(r.Context(), record)
	if err != nil {
		fail(w, err)
		return
	}
	if v.State != "ready" || v.Revision != in.Revision {
		fail(w, domain.ErrConflict)
		return
	}
	if in.ProviderID != "" {
		err = s.store.UpdateSharedProvider(r.Context(), s.workspaceID, record.ConversationID, in.ProviderID)
	} else {
		_, err = s.agent.UpdatePermissionProfile(r.Context(), s.workspaceID, record.ConversationID, in.Profile)
	}
	if err != nil {
		fail(w, err)
		return
	}
	v, err = s.sharedOwnerSnapshot(r.Context(), record)
	if err != nil {
		fail(w, err)
		return
	}
	write(w, 200, v)
}
func (s *Server) sharedApprovals(w http.ResponseWriter, r *http.Request) {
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
		var items []domain.ApprovalRequest
		if e = s.sharedRemoteJSON(r.Context(), b, "GET", "/conversations/"+url.PathEscape(record.ConversationID)+"/approvals", nil, &items); e != nil {
			fail(w, e)
			return
		}
		write(w, 200, items)
		return
	}
	items, err := s.agent.PendingApprovals(r.Context(), s.workspaceID, record.ConversationID)
	if err != nil {
		fail(w, err)
		return
	}
	write(w, 200, items)
}
func (s *Server) sharedApprovalDecision(w http.ResponseWriter, r *http.Request) {
	record, err := s.store.SharedConversation(r.Context(), s.workspaceID, r.PathValue("id"))
	if err != nil {
		fail(w, err)
		return
	}
	var in struct {
		Choice string `json:"choice"`
	}
	if !decode(w, r, &in) {
		return
	}
	if record.Role == "mirror" {
		b, e := s.mirrorBinding(record)
		if e != nil {
			fail(w, e)
			return
		}
		var result domain.ApprovalRequest
		if e = s.sharedRemoteJSON(r.Context(), b, "POST", "/conversations/"+url.PathEscape(record.ConversationID)+"/approvals/"+url.PathEscape(r.PathValue("approval")), in, &result); e != nil {
			fail(w, e)
			return
		}
		write(w, 200, result)
		return
	}
	items, err := s.agent.PendingApprovals(r.Context(), s.workspaceID, record.ConversationID)
	if err != nil {
		fail(w, err)
		return
	}
	found := false
	for _, item := range items {
		if item.ID == r.PathValue("approval") {
			found = true
		}
	}
	if !found {
		fail(w, domain.ErrNotFound)
		return
	}
	result, err := s.agent.ResolveApproval(r.Context(), s.workspaceID, r.PathValue("approval"), in.Choice)
	if err != nil {
		fail(w, err)
		return
	}
	write(w, 200, result)
}

type sharedResponseBuffer struct {
	header http.Header
	status int
	body   bytes.Buffer
}

func (b *sharedResponseBuffer) Header() http.Header { return b.header }
func (b *sharedResponseBuffer) WriteHeader(status int) {
	if b.status == 0 {
		b.status = status
	}
}
func (b *sharedResponseBuffer) Write(data []byte) (int, error) {
	if b.status == 0 {
		b.status = 200
	}
	return b.body.Write(data)
}
func (s *Server) sharedPublish(w http.ResponseWriter, r *http.Request) {
	unlock := s.lockSharedConversation(r.PathValue("id"))
	defer unlock()
	buffer := &sharedResponseBuffer{header: make(http.Header)}
	s.sharedPublishOperation(buffer, r)
	if err := s.store.AbortUnpublishedSharedTransfer(context.WithoutCancel(r.Context()), s.workspaceID, r.PathValue("id")); err != nil {
		fail(w, fmt.Errorf("同步未能完成且本地执行状态回滚失败，请重试并核查会话：%w", err))
		return
	}
	for key, values := range buffer.header {
		w.Header()[key] = values
	}
	if buffer.status == 0 {
		buffer.status = 500
	}
	w.WriteHeader(buffer.status)
	_, _ = io.Copy(w, &buffer.body)
}
func (s *Server) lockSharedConversation(id string) func() {
	s.sharedMu.Lock()
	if s.sharedLocks == nil {
		s.sharedLocks = make(map[string]*sync.Mutex)
	}
	m := s.sharedLocks[id]
	if m == nil {
		m = &sync.Mutex{}
		s.sharedLocks[id] = m
	}
	s.sharedMu.Unlock()
	m.Lock()
	return m.Unlock
}

func (s *Server) cacheSharedDownload(ctx context.Context, f sharedFile, key string, body io.Reader) (artifact storage.Artifact, retErr error) {
	temp, err := os.CreateTemp("", "o-shared-download-")
	if err != nil {
		return artifact, err
	}
	defer func() { retErr = errors.Join(retErr, temp.Close(), os.Remove(temp.Name())) }()
	h := sha256.New()
	size, err := io.Copy(io.MultiWriter(temp, h), io.LimitReader(body, f.ByteSize+1))
	if err != nil {
		return artifact, err
	}
	if size != f.ByteSize || hex.EncodeToString(h.Sum(nil)) != f.SHA256 {
		return artifact, fmt.Errorf("产物传输摘要不一致，未确认同步完成：%w", domain.ErrConflict)
	}
	if _, err = temp.Seek(0, io.SeekStart); err != nil {
		return artifact, err
	}
	return s.artifacts.StoreFromReader(ctx, s.workspaceID, filepath.Base(f.Path), "application/octet-stream", key, f.ByteSize, f.SHA256, temp, time.Now().UTC())
}
