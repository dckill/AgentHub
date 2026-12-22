import { useEffect, useRef, useState } from 'react';

/** Debounce searches and scope the cache to the current data source. */
export function useSearch<T>(
    query: string,
    searchFn: (query: string) => Promise<T[]>,
): { results: T[]; isSearching: boolean } {
    const [result, setResult] = useState<{ results: T[]; isSearching: boolean }>({
        results: [],
        isSearching: false,
    });
    const cache = useRef(new Map<string, T[]>());
    useEffect(() => {
        cache.current.clear();
    }, [searchFn]);
    useEffect(() => {
        if (!query.trim()) {
            setResult((current) =>
                current.results.length || current.isSearching ? { results: [], isSearching: false } : current,
            );
            return;
        }
        const cached = cache.current.get(query);
        if (cached) {
            setResult({ results: cached, isSearching: false });
            return;
        }
        let cancelled = false;
        let attempt = 0;
        let timer: ReturnType<typeof setTimeout>;
        const run = async () => {
            try {
                const results = await searchFn(query);
                if (cancelled) return;
                if (cache.current.size >= 32) cache.current.delete(cache.current.keys().next().value!);
                cache.current.set(query, results);
                setResult({ results, isSearching: false });
            } catch {
                if (cancelled) return;
                if (attempt < 2) timer = setTimeout(run, 1000 * 2 ** attempt++);
                else setResult({ results: [], isSearching: false });
            }
        };
        setResult((current) => (current.isSearching ? current : { results: [], isSearching: true }));
        timer = setTimeout(run, 300);
        return () => {
            cancelled = true;
            clearTimeout(timer);
        };
    }, [query, searchFn]);
    return result;
}
