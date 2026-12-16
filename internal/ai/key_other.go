//go:build !windows

package ai

// Without a platform key store, keep the credential in process memory only.
const persistentKeys = false

func cryptKey([]byte, bool) ([]byte, error) { return nil, nil }
