package httpapi

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"axiom.local/agent/internal/storage"
)

func TestEmptyExecutionStateListsAreArrays(t *testing.T) {
	dir := t.TempDir()
	store, err := storage.Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	owner, err := store.EnsureLocalWorkspaceOwner(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	for attempt := 0; attempt < 2; attempt++ {
		server := &Server{store: store, workspaceID: owner}
		for _, call := range []struct {
			path    string
			handler http.HandlerFunc
		}{
			{"/api/v1/tasks", server.executionTaskList}, {"/api/v1/nodes", server.executionNodeList},
		} {
			response := httptest.NewRecorder()
			call.handler(response, httptest.NewRequest(http.MethodGet, call.path, nil))
			if response.Code != http.StatusOK || strings.TrimSpace(response.Body.String()) != "[]" {
				t.Fatalf("%s empty state after restart=%v: status=%d body=%s", call.path, attempt > 0, response.Code, response.Body.String())
			}
		}
		if err := store.Close(); err != nil {
			t.Fatal(err)
		}
		if attempt == 0 {
			store, err = storage.Open(dir)
			if err != nil {
				t.Fatal(err)
			}
		}
	}
}
