package httpapi

import (
	"axiom.local/agent/internal/agent"
	"axiom.local/agent/internal/artifactstore"
	"axiom.local/agent/internal/deviceaccount"
	"axiom.local/agent/internal/domain"
	"axiom.local/agent/internal/evolution"
	"axiom.local/agent/internal/pluginforge"
	"axiom.local/agent/internal/pluginruntime"
	"axiom.local/agent/internal/provider"
	"axiom.local/agent/internal/secure"
	"axiom.local/agent/internal/storage"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

type sharedTestTransport func(*http.Request) (*http.Response, error)

func (f sharedTestTransport) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

type sharedTestHost struct {
	api                    *Server
	store                  *storage.Store
	providers              *provider.Service
	agent                  *agent.Service
	artifacts              *artifactstore.Service
	vault                  *secure.Vault
	owner, data, workspace string
}

func newSharedTestHost(t *testing.T, ctx context.Context) sharedTestHost {
	t.Helper()
	h := sharedTestHost{data: t.TempDir(), workspace: t.TempDir()}
	var err error
	h.store, err = storage.Open(h.data)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { h.store.Close() })
	h.owner, err = h.store.EnsureLocalWorkspaceOwner(ctx)
	if err != nil {
		t.Fatal(err)
	}
	h.vault, err = secure.Open(h.data)
	if err != nil {
		t.Fatal(err)
	}
	h.providers = provider.New(h.store, h.vault)
	e := evolution.New(h.store)
	if _, err = e.EnsureSeed(ctx, h.owner); err != nil {
		t.Fatal(err)
	}
	repo, err := pluginforge.OpenRepository(h.data)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { repo.Close() })
	runtimeService, err := pluginruntime.NewWithData(h.workspace, filepath.Join(h.data, "plugins"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { runtimeService.Close() })
	forge := pluginforge.NewService(repo, runtimeService, h.data, h.workspace)
	h.agent, err = agent.New(ctx, h.store, h.providers, forge, e, h.workspace, h.data, t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	h.artifacts, err = artifactstore.New(h.data, h.store)
	if err != nil {
		t.Fatal(err)
	}
	h.agent.SetArtifactStore(h.artifacts)
	h.api = &Server{workspaceID: h.owner, store: h.store, agent: h.agent, providers: h.providers, evolution: e, artifacts: h.artifacts}
	return h
}
func sharedTestRequest(t *testing.T, base, method, path, key, token string, cookie *http.Cookie, input, out any) int {
	t.Helper()
	var body io.Reader
	if input != nil {
		raw, err := json.Marshal(input)
		if err != nil {
			t.Fatal(err)
		}
		body = bytes.NewReader(raw)
	}
	req, err := http.NewRequest(method, base+path, body)
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Content-Type", "application/json")
	if key != "" {
		req.Header.Set("Idempotency-Key", key)
	}
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	if cookie != nil {
		req.AddCookie(cookie)
		req.Header.Set("Origin", base)
	}
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	if out != nil {
		if res.StatusCode >= 300 {
			data, _ := io.ReadAll(res.Body)
			t.Fatalf("%s %s: %d %s", method, path, res.StatusCode, data)
		}
		if err = json.NewDecoder(res.Body).Decode(out); err != nil {
			t.Fatal(err)
		}
	}
	return res.StatusCode
}
func bindSharedTestDevice(t *testing.T, ctx context.Context, local sharedTestHost, cloudURL string, cookie *http.Cookie) *deviceaccount.Service {
	t.Helper()
	account, err := deviceaccount.New(ctx, local.store, local.vault, func(c context.Context, b deviceaccount.Binding, observed func()) error {
		observed()
		<-c.Done()
		return c.Err()
	}, nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(account.Close)
	state, err := account.Begin(ctx, cloudURL, "Test PC", runtime.GOOS)
	if err != nil {
		t.Fatal(err)
	}
	u, err := url.Parse(state.VerificationURL)
	if err != nil {
		t.Fatal(err)
	}
	status := sharedTestRequest(t, cloudURL, "POST", "/api/v1/auth/device/approve", "", "", cookie, map[string]string{"code": u.Query().Get("device_login")}, nil)
	if status != 200 {
		t.Fatal(status)
	}
	deadline := time.Now().Add(10 * time.Second)
	for time.Now().Before(deadline) {
		if account.Status().State == "connected" {
			local.api.SetDeviceAccount(account)
			return account
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatal("device sign-in did not converge")
	return nil
}
func TestSharedConversationCloudExecutionAndVerifiedLocalArtifacts(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	cloud, local := newSharedTestHost(t, ctx), newSharedTestHost(t, ctx)
	var cloudCalls, localCalls atomic.Int32
	var sharedWorkdir atomic.Value
	model := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var in struct {
			Model    string `json:"model"`
			Messages []struct {
				Content any `json:"content"`
			} `json:"messages"`
		}
		if err := json.NewDecoder(r.Body).Decode(&in); err != nil {
			t.Error(err)
		}
		raw, e := json.Marshal(in.Messages)
		if e != nil {
			t.Error(e)
		}
		if !strings.Contains(string(raw), "SHARED_PROJECT_RULE") {
			t.Error("project instructions absent from actual cloud model request")
		}
		if in.Model != "cloud-only" {
			localCalls.Add(1)
			t.Error("cloud send used local model", in.Model)
		} else {
			cloudCalls.Add(1)
		}
		if path, ok := sharedWorkdir.Load().(string); ok {
			if err := os.WriteFile(filepath.Join(path, "cloud-result.txt"), []byte("verified cloud output"), 0600); err != nil {
				t.Error(err)
			}
		}
		w.Header().Set("Content-Type", "application/json")
		json.NewEncoder(w).Encode(map[string]any{"choices": []any{map[string]any{"message": map[string]string{"role": "assistant", "content": "Cloud reply with a durable result."}}}})
	}))
	defer model.Close()
	cloudProvider, err := cloud.providers.Create(ctx, cloud.owner, provider.Input{Name: "Cloud", Kind: provider.KindOpenAICompatible, BaseURL: model.URL + "/v1", Model: "cloud-only", APIKey: "synthetic-cloud-key"})
	if err != nil {
		t.Fatal(err)
	}
	localProvider, err := local.providers.Create(ctx, local.owner, provider.Input{Name: "PC", Kind: provider.KindOpenAICompatible, BaseURL: model.URL + "/v1", Model: "pc-only", APIKey: "synthetic-local-key"})
	if err != nil {
		t.Fatal(err)
	}
	cloud.api.SetRemoteAuthentication(strings.Repeat("b", 32))
	cloud.api.SetDeviceAuthorizationVault(cloud.vault)
	server := httptest.NewServer(cloud.api.Handler())
	defer server.Close()
	cloud.api.frontendOrigin = server.URL
	if err = cloud.store.CreateAuthSession(ctx, hashToken("test-shared-session"), cloud.owner, time.Now().Add(time.Hour)); err != nil {
		t.Fatal(err)
	}
	cookie := &http.Cookie{Name: authCookieName, Value: "test-shared-session"}
	account := bindSharedTestDevice(t, ctx, local, server.URL, cookie)
	localServer := httptest.NewServer(local.api.Handler())
	defer localServer.Close()
	source, err := local.agent.Create(ctx, local.owner, "One shared conversation", localProvider.ID)
	if err != nil {
		t.Fatal(err)
	}
	project := domain.Project{ID: "shared_source_project", UserID: local.owner, Name: "Source project", Workdir: local.workspace, Instructions: "SHARED_PROJECT_RULE", InstructionsEnabled: true, CreatedAt: time.Now().UTC(), UpdatedAt: time.Now().UTC()}
	if err = local.store.CreateProject(ctx, project); err != nil {
		t.Fatal(err)
	}
	if err = local.store.UpdateConversationProject(ctx, local.owner, source.ID, project.ID); err != nil {
		t.Fatal(err)
	}
	if err = local.store.AddMessage(ctx, local.owner, domain.Message{ID: "msg_shared_history", ConversationID: source.ID, Role: "user", Content: "Keep this context", CreatedAt: time.Now().UTC()}); err != nil {
		t.Fatal(err)
	}
	if err = os.Mkdir(filepath.Join(local.workspace, "nested"), 0700); err != nil {
		t.Fatal(err)
	}
	if err = os.WriteFile(filepath.Join(local.workspace, "nested", "input.txt"), []byte("original project input"), 0600); err != nil {
		t.Fatal(err)
	}

	if err = local.store.AddTraceEvent(ctx, local.owner, domain.TraceEvent{ID: "shared_source_event", ConversationID: source.ID, Kind: "test.source_history", Details: json.RawMessage(`{"retained":true}`), CreatedAt: time.Now().UTC()}); err != nil {
		t.Fatal(err)
	}
	// Import has committed, but its HTTP response is lost before activation.
	// Both runtimes must keep execution fenced, then retry from the frozen export.
	var importLoss atomic.Bool
	importLoss.Store(true)
	local.api.sharedClient = &http.Client{Transport: sharedTestTransport(func(req *http.Request) (*http.Response, error) {
		res, e := http.DefaultTransport.RoundTrip(req)
		if e != nil {
			return nil, e
		}
		if strings.HasSuffix(req.URL.Path, "/import") && importLoss.Swap(false) {
			res.Body.Close()
			return nil, io.ErrUnexpectedEOF
		}
		return res, nil
	})}
	statusBefore := sharedTestRequest(t, localServer.URL, "POST", "/api/v1/shared/conversations/"+source.ID+"/publish", "", "", nil, map[string]string{"providerId": cloudProvider.ID}, nil)
	if statusBefore < 300 {
		t.Fatal("import response loss did not occur")
	}
	if _, err = cloud.agent.Submit(ctx, cloud.owner, source.ID, "must not run before activation"); !errors.Is(err, domain.ErrConflict) {
		t.Fatal("cloud ran before durable handoff", err)
	}
	if _, err = local.agent.Submit(ctx, local.owner, source.ID, "must not run during unknown import"); !errors.Is(err, domain.ErrConflict) {
		t.Fatal("PC ran during unknown handoff", err)
	}
	local.api.sharedClient = nil
	var published sharedSnapshot
	sharedTestRequest(t, localServer.URL, "GET", "/api/v1/shared/conversations/"+source.ID+"/sync", "", "", nil, nil, &published)
	if published.State != "ready" || published.Conversation.ID != source.ID || published.Conversation.ProviderID != cloudProvider.ID || len(published.Files) != 1 {
		t.Fatalf("bad publish: %+v", published)
	}
	if len(published.Trace) != 1 || published.Trace[0].Kind != "test.source_history" {
		t.Fatal("source diagnostics lost", published.Trace)
	}
	ownerBinding, err := cloud.store.SharedConversation(ctx, cloud.owner, source.ID)
	if err != nil {
		t.Fatal(err)
	}
	sharedWorkdir.Store(ownerBinding.Workdir)
	copied, err := os.ReadFile(filepath.Join(ownerBinding.Workdir, "nested", "input.txt"))
	if err != nil || string(copied) != "original project input" {
		t.Fatal("cloud workspace input not consumed", string(copied), err)
	}
	// Raw old endpoints and direct runtime calls cannot revive the source PC.
	status := sharedTestRequest(t, localServer.URL, "POST", "/api/v2/agent/conversations/"+source.ID+"/turns", "", "", nil, map[string]string{"content": "must not run locally"}, nil)
	if status != 409 {
		t.Fatal("legacy route not fenced", status)
	}
	if _, err = local.agent.Submit(ctx, local.owner, source.ID, "direct bypass"); !errors.Is(err, domain.ErrConflict) {
		t.Fatal("runtime bypass", err)
	}
	var receipt domain.TurnReceipt
	input := map[string]any{"revision": published.Revision, "content": "Continue on cloud"}
	sharedTestRequest(t, localServer.URL, "POST", "/api/v1/shared/conversations/"+source.ID+"/messages", "send-once", "", nil, input, &receipt)
	if receipt.ConversationID != source.ID || receipt.TurnID == "" {
		t.Fatal(receipt)
	}
	deadline := time.Now().Add(15 * time.Second)
	var synced sharedSnapshot
	for time.Now().Before(deadline) {
		sharedTestRequest(t, localServer.URL, "GET", "/api/v1/shared/conversations/"+source.ID+"/sync", "", "", nil, nil, &synced)
		if synced.State == "ready" && len(synced.Conversation.Messages) == 3 {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	if synced.State != "ready" || len(synced.Conversation.Messages) != 3 || len(synced.Files) != 2 || cloudCalls.Load() != 1 || localCalls.Load() != 0 {
		t.Fatalf("did not converge: %+v calls=%d local=%d", synced, cloudCalls.Load(), localCalls.Load())
	}
	for _, f := range synced.Files {
		if f.LocalArtifactID == "" {
			t.Fatal("no durable local artifact", f)
		}
		a, file, e := local.artifacts.Open(ctx, local.owner, f.LocalArtifactID)
		if e != nil {
			t.Fatal(e)
		}
		data, e := io.ReadAll(file)
		file.Close()
		if e != nil || a.SHA256 != f.SHA256 {
			t.Fatal(e, a)
		}
		if f.Path == "cloud-result.txt" && string(data) != "verified cloud output" {
			t.Fatal(string(data))
		}
	}
	original, _ := os.ReadFile(filepath.Join(local.workspace, "nested", "input.txt"))
	if string(original) != "original project input" {
		t.Fatal("original project overwritten")
	}
	// Same key reaches the SAME cloud receipt after completion; no second model call.
	b, err := account.RemoteBinding()
	if err != nil {
		t.Fatal(err)
	}
	var duplicate domain.TurnReceipt
	sharedTestRequest(t, server.URL, "POST", "/api/v1/nodes/shared/conversations/"+source.ID+"/messages", "send-once", b.Credential, nil, input, &duplicate)
	if duplicate.TurnID != receipt.TurnID || cloudCalls.Load() != 1 {
		t.Fatal("duplicate executed", duplicate)
	}
	if status = sharedTestRequest(t, server.URL, "POST", "/api/v1/nodes/shared/conversations/"+source.ID+"/messages", "stale", ""+b.Credential, nil, input, nil); status != 409 {
		t.Fatal("stale accepted", status)
	}

	// Unchanged snapshots transfer no files; a corrupt download cannot poison the
	// immutable cache and must not acknowledge the new revision.
	var downloads atomic.Int32
	var corrupt atomic.Bool
	var dropResponse atomic.Bool
	local.api.sharedClient = &http.Client{Transport: sharedTestTransport(func(req *http.Request) (*http.Response, error) {
		res, e := http.DefaultTransport.RoundTrip(req)
		if e != nil {
			return nil, e
		}
		if strings.Contains(req.URL.Path, "/files/") {
			downloads.Add(1)
			if corrupt.Load() {
				res.Body.Close()
				res.Body = io.NopCloser(strings.NewReader("corrupted transport bytes"))
			}
		}
		if req.Method == "POST" && strings.HasSuffix(req.URL.Path, "/messages") && dropResponse.Swap(false) {
			res.Body.Close()
			return nil, io.ErrUnexpectedEOF
		}
		return res, nil
	})}
	sharedTestRequest(t, localServer.URL, "GET", "/api/v1/shared/conversations/"+source.ID+"/sync", "", "", nil, nil, &synced)
	if downloads.Load() != 0 {
		t.Fatal("unchanged files transferred again", downloads.Load())
	}
	if err = os.WriteFile(filepath.Join(ownerBinding.Workdir, "cloud-result.txt"), []byte("changed cloud output"), 0600); err != nil {
		t.Fatal(err)
	}
	corrupt.Store(true)
	var damaged sharedSnapshot
	sharedTestRequest(t, localServer.URL, "GET", "/api/v1/shared/conversations/"+source.ID+"/sync", "", "", nil, nil, &damaged)
	if damaged.State != "sync_error" || damaged.Revision != synced.Revision {
		t.Fatal("corrupt download acknowledged", damaged)
	}
	corrupt.Store(false)
	downloads.Store(0)
	sharedTestRequest(t, localServer.URL, "GET", "/api/v1/shared/conversations/"+source.ID+"/sync", "", "", nil, nil, &synced)
	if synced.State != "ready" || downloads.Load() != 1 {
		t.Fatal("retry did not download only changed file", synced.State, downloads.Load())
	}
	for _, f := range synced.Files {
		if f.Path == "cloud-result.txt" {
			_, file, e := local.artifacts.Open(ctx, local.owner, f.LocalArtifactID)
			if e != nil {
				t.Fatal(e)
			}
			data, e := io.ReadAll(file)
			closeErr := file.Close()
			if e != nil || closeErr != nil || string(data) != "changed cloud output" {
				t.Fatal("cache not recovered", string(data), e, closeErr)
			}
		}
	}
	// The cloud accepts this send but its response is lost. After syncing history,
	// resending the same key with the new revision returns that exact turn.
	lostInput := map[string]any{"revision": synced.Revision, "content": "Send exactly once despite response loss"}
	dropResponse.Store(true)
	if status = sharedTestRequest(t, localServer.URL, "POST", "/api/v1/shared/conversations/"+source.ID+"/messages", "lost-response", "", nil, lostInput, nil); status < 300 {
		t.Fatal("loss fixture did not fail")
	}
	deadline = time.Now().Add(15 * time.Second)
	for time.Now().Before(deadline) {
		sharedTestRequest(t, localServer.URL, "GET", "/api/v1/shared/conversations/"+source.ID+"/sync", "", "", nil, nil, &synced)
		if synced.State == "ready" && len(synced.Conversation.Messages) == 5 {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	if synced.State != "ready" || len(synced.Conversation.Messages) != 5 || cloudCalls.Load() != 2 {
		t.Fatal("accepted lost-response send missing", synced.State, cloudCalls.Load())
	}
	lostInput["revision"] = synced.Revision
	var retried domain.TurnReceipt
	sharedTestRequest(t, localServer.URL, "POST", "/api/v1/shared/conversations/"+source.ID+"/messages", "lost-response", "", nil, lostInput, &retried)
	if retried.TurnID == "" || cloudCalls.Load() != 2 {
		t.Fatal("lost response executed twice", retried, cloudCalls.Load())
	}
	var again domain.TurnReceipt
	sharedTestRequest(t, localServer.URL, "POST", "/api/v1/shared/conversations/"+source.ID+"/messages", "lost-response", "", nil, lostInput, &again)
	if again.TurnID != retried.TurnID || cloudCalls.Load() != 2 {
		t.Fatal("local receipt not durable", again)
	}
	// Legacy title mutation is forwarded to the owner and read back on this PC.
	var renamed domain.ConversationDetail
	sharedTestRequest(t, localServer.URL, "PATCH", "/api/v1/conversations/"+source.ID, "", "", nil, map[string]string{"title": "One authoritative title"}, &renamed)
	ownerDetail, e := cloud.store.Conversation(ctx, cloud.owner, source.ID)
	if e != nil || renamed.Title != ownerDetail.Title || renamed.Title != "One authoritative title" {
		t.Fatal("title not authoritative", renamed.Title, ownerDetail.Title, e)
	}
	sharedTestRequest(t, localServer.URL, "GET", "/api/v1/shared/conversations/"+source.ID+"/sync", "", "", nil, nil, &synced)
	var settings sharedSnapshot
	sharedTestRequest(t, localServer.URL, "PUT", "/api/v1/shared/conversations/"+source.ID+"/settings", "", "", nil, map[string]string{"revision": synced.Revision, "profile": "read_only"}, &settings)
	ownerDetail, e = cloud.store.Conversation(ctx, cloud.owner, source.ID)
	if e != nil || settings.Conversation.PermissionProfile != "read_only" || ownerDetail.PermissionProfile != "read_only" {
		t.Fatal("permission change not consumed", settings.Conversation.PermissionProfile, e)
	}
	synced = settings

	// The old local retry route cannot resolve a cloud turn. The shared operation
	// retries on the owner and atomically journals the same receipt for duplicates.
	now := time.Now().UTC()
	failedInput := domain.Message{ID: "shared_failed_input", ConversationID: source.ID, Role: "user", Content: "Retry this cloud failure", CreatedAt: now}
	failedTurn := domain.AgentTurn{ID: "shared_failed_turn", ConversationID: source.ID, ProviderID: cloudProvider.ID, AgentGenerationID: synced.Conversation.AgentGenerationID, AgentDefinitionDigest: synced.Conversation.AgentDefinitionDigest, PermissionProfile: domain.PermissionProfile("read_only"), StartedAt: now, UpdatedAt: now}
	if err = cloud.store.StartAgentTurn(ctx, cloud.owner, failedTurn, failedInput, json.RawMessage(`{}`)); err != nil {
		t.Fatal(err)
	}
	if err = cloud.store.FinishAgentTurn(ctx, cloud.owner, failedTurn.ID, "failed", "model_failure", nil, json.RawMessage(`{}`)); err != nil {
		t.Fatal(err)
	}
	sharedTestRequest(t, localServer.URL, "GET", "/api/v1/shared/conversations/"+source.ID+"/sync", "", "", nil, nil, &synced)
	retryInput := map[string]any{"operation": "retry", "turnId": failedTurn.ID, "revision": synced.Revision}
	var cloudRetry domain.TurnReceipt
	sharedTestRequest(t, localServer.URL, "POST", "/api/v1/shared/conversations/"+source.ID+"/operations", "retry-once", "", nil, retryInput, &cloudRetry)
	deadline = time.Now().Add(15 * time.Second)
	for time.Now().Before(deadline) {
		sharedTestRequest(t, localServer.URL, "GET", "/api/v1/shared/conversations/"+source.ID+"/sync", "", "", nil, nil, &synced)
		if synced.State == "ready" && len(synced.Conversation.Messages) == 7 {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	var repeatedRetry domain.TurnReceipt
	sharedTestRequest(t, localServer.URL, "POST", "/api/v1/shared/conversations/"+source.ID+"/operations", "retry-once", "", nil, retryInput, &repeatedRetry)
	if repeatedRetry.TurnID != cloudRetry.TurnID || cloudCalls.Load() != 3 || localCalls.Load() != 0 || len(synced.Conversation.Messages) != 7 {
		t.Fatal("cloud retry duplicated or ran on PC", repeatedRetry, cloudCalls.Load(), localCalls.Load(), len(synced.Conversation.Messages))
	}
	// A second signed-in PC discovers this conversation and receives its cache.
	other := newSharedTestHost(t, ctx)
	bindSharedTestDevice(t, ctx, other, server.URL, cookie)
	otherServer := httptest.NewServer(other.api.Handler())
	defer otherServer.Close()
	var directory []sharedSummary
	sharedTestRequest(t, otherServer.URL, "GET", "/api/v1/shared/conversations", "", "", nil, nil, &directory)
	if len(directory) != 1 || directory[0].ConversationID != source.ID {
		t.Fatal(directory)
	}
	var otherSnapshot sharedSnapshot
	sharedTestRequest(t, otherServer.URL, "GET", "/api/v1/shared/conversations/"+source.ID+"/sync", "", "", nil, nil, &otherSnapshot)
	if otherSnapshot.Revision != synced.Revision || len(otherSnapshot.Files) != 2 {
		t.Fatal("other PC diverged", otherSnapshot)
	}
	// Reopen the database and independently read back the mirror and object bytes.
	reopened, err := storage.OpenExisting(local.data)
	if err != nil {
		t.Fatal(err)
	}
	defer reopened.Close()
	durable, err := reopened.SharedConversation(ctx, local.owner, source.ID)
	if err != nil || durable.Revision != synced.Revision || durable.State != "ready" {
		t.Fatal(durable, err)
	}
	// Network failure preserves the durable cache and blocks subsequent send.
	server.Close()
	var offline sharedSnapshot
	sharedTestRequest(t, localServer.URL, "GET", "/api/v1/shared/conversations/"+source.ID+"/sync", "", "", nil, nil, &offline)
	if offline.State != "sync_error" || len(offline.Conversation.Messages) != 7 {
		t.Fatal("offline cache lost", offline)
	}
	if status = sharedTestRequest(t, localServer.URL, "POST", "/api/v1/shared/conversations/"+source.ID+"/messages", "offline", "", nil, map[string]string{"revision": offline.Revision, "content": "offline message"}, nil); status != 409 {
		t.Fatal("offline dispatched", status)
	}
	if localCalls.Load() != 0 {
		t.Fatal("fell back to local runtime")
	}
}

func TestSharedCloudBrowserCreateAndAdoptReadBack(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	cloud := newSharedTestHost(t, ctx)
	p, err := cloud.providers.Create(ctx, cloud.owner, provider.Input{Name: "Cloud", Kind: "openai-compatible", BaseURL: "http://127.0.0.1:1", Model: "cloud-only", APIKey: "fake"})
	if err != nil {
		t.Fatal(err)
	}
	cloud.api.SetRemoteAuthentication(strings.Repeat("a", 32))
	server := httptest.NewServer(cloud.api.Handler())
	defer server.Close()
	cloud.api.frontendOrigin = server.URL
	if err = cloud.store.CreateAuthSession(ctx, hashToken("cloud-browser-session"), cloud.owner, time.Now().Add(time.Hour)); err != nil {
		t.Fatal(err)
	}
	cookie := &http.Cookie{Name: authCookieName, Value: "cloud-browser-session"}
	input := map[string]string{"providerId": p.ID, "permissionProfile": "read_only"}
	var created sharedSnapshot
	sharedTestRequest(t, server.URL, "POST", "/api/v1/shared/conversations", "create-once", "", cookie, input, &created)
	record, err := cloud.store.SharedConversation(ctx, cloud.owner, created.Conversation.ID)
	if err != nil || record.Role != "owner" || record.Workdir == cloud.workspace || created.Conversation.PermissionProfile != "read_only" {
		t.Fatal("new cloud workspace/model not consumed", record, err)
	}
	var retry sharedSnapshot
	sharedTestRequest(t, server.URL, "POST", "/api/v1/shared/conversations", "create-once", "", cookie, input, &retry)
	if retry.Conversation.ID != created.Conversation.ID {
		t.Fatal("duplicate cloud conversation", retry)
	}
	if status := sharedTestRequest(t, server.URL, "POST", "/api/v1/shared/conversations", "create-once", "", cookie, map[string]string{"providerId": "different-provider", "permissionProfile": "read_only"}, nil); status != 409 {
		t.Fatal("create key allowed changed model", status)
	}
	prior, err := cloud.agent.Create(ctx, cloud.owner, "Existing Linux conversation", p.ID)
	if err != nil {
		t.Fatal(err)
	}
	if status := sharedTestRequest(t, server.URL, "POST", "/api/v1/shared/conversations/"+prior.ID+"/publish", "", "", cookie, map[string]string{"providerId": "missing-model"}, nil); status < 300 {
		t.Fatal("unknown model adopted")
	}
	if _, err = cloud.store.SharedConversation(ctx, cloud.owner, prior.ID); !errors.Is(err, domain.ErrNotFound) {
		t.Fatal("failed adoption committed binding", err)
	}
	var adopted sharedSnapshot
	sharedTestRequest(t, server.URL, "POST", "/api/v1/shared/conversations/"+prior.ID+"/publish", "", "", cookie, map[string]string{"providerId": p.ID}, &adopted)
	record, err = cloud.store.SharedConversation(ctx, cloud.owner, prior.ID)
	if err != nil || record.Workdir != cloud.workspace || record.Role != "owner" || adopted.State != "ready" || adopted.Conversation.ID != prior.ID {
		t.Fatal("existing Linux context not adopted", record, adopted, err)
	}
}

func TestSharedInventoryRetainsHistoricalAttachments(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	host := newSharedTestHost(t, ctx)
	root := host.workspace
	dir := filepath.Join(root, ".o-task-inputs", "conversation", "artifact")
	if err := os.MkdirAll(dir, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "notes.txt"), []byte("historical attachment"), 0600); err != nil {
		t.Fatal(err)
	}
	internal := filepath.Join(root, ".o-shared", "other-conversation")
	if err := os.MkdirAll(internal, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(internal, "private.txt"), []byte("other conversation"), 0600); err != nil {
		t.Fatal(err)
	}
	inventory, err := host.api.sharedInventory(ctx, root, "historical-inputs")
	if err != nil || len(inventory) != 1 || inventory[0].Path != ".o-task-inputs/conversation/artifact/notes.txt" {
		t.Fatal("historical attachment lost or unrelated cache included", inventory, err)
	}
	target, err := host.api.materializeSharedImport(ctx, "historical-copy", "digest", inventory)
	if err != nil {
		t.Fatal(err)
	}
	data, err := os.ReadFile(filepath.Join(target, filepath.FromSlash(inventory[0].Path)))
	if err != nil || string(data) != "historical attachment" {
		t.Fatal("attachment not materialized", string(data), err)
	}
}
