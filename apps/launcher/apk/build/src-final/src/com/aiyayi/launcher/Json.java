package com.aiyayi.launcher;

import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/** Minimal JSON parse/serialize (objects, arrays, strings, numbers, booleans, null). */
public final class Json {
    public static class JsonException extends Exception {
        JsonException(String m) { super(m); }
    }

    public static Object parse(String s) throws JsonException {
        P p = new P(s);
        p.ws();
        Object v = p.value();
        p.ws();
        if (p.i < p.n) throw new JsonException("trailing data at " + p.i);
        return v;
    }

    private static final class P {
        final String s; final int n; int i = 0;
        P(String s) { this.s = s; this.n = s.length(); }
        void ws() { while (i < n && " \t\r\n".indexOf(s.charAt(i)) >= 0) i++; }
        char peek() throws JsonException {
            if (i >= n) throw new JsonException("unexpected end");
            return s.charAt(i);
        }
        Object value() throws JsonException {
            char c = peek();
            switch (c) {
                case '{': return obj();
                case '[': return arr();
                case '"': return str();
                case 't': expect("true"); return Boolean.TRUE;
                case 'f': expect("false"); return Boolean.FALSE;
                case 'n': expect("null"); return null;
                default: return num();
            }
        }
        void expect(String w) throws JsonException {
            if (!s.startsWith(w, i)) throw new JsonException("bad literal at " + i);
            i += w.length();
        }
        Map<String, Object> obj() throws JsonException {
            Map<String, Object> m = new LinkedHashMap<>();
            i++; ws();
            if (peek() == '}') { i++; return m; }
            while (true) {
                ws();
                if (peek() != '"') throw new JsonException("key expected at " + i);
                String k = str();
                ws();
                if (peek() != ':') throw new JsonException("':' expected at " + i);
                i++; ws();
                m.put(k, value());
                ws();
                char c = peek();
                if (c == ',') { i++; continue; }
                if (c == '}') { i++; return m; }
                throw new JsonException("',' or '}' expected at " + i);
            }
        }
        List<Object> arr() throws JsonException {
            List<Object> l = new ArrayList<>();
            i++; ws();
            if (peek() == ']') { i++; return l; }
            while (true) {
                ws();
                l.add(value());
                ws();
                char c = peek();
                if (c == ',') { i++; continue; }
                if (c == ']') { i++; return l; }
                throw new JsonException("',' or ']' expected at " + i);
            }
        }
        String str() throws JsonException {
            if (peek() != '"') throw new JsonException("quote expected at " + i);
            i++;
            StringBuilder b = new StringBuilder();
            while (true) {
                if (i >= n) throw new JsonException("unterminated string");
                char c = s.charAt(i++);
                if (c == '"') return b.toString();
                if (c == '\\') {
                    if (i >= n) throw new JsonException("bad escape");
                    char e = s.charAt(i++);
                    switch (e) {
                        case '"': b.append('"'); break;
                        case '\\': b.append('\\'); break;
                        case '/': b.append('/'); break;
                        case 'b': b.append('\b'); break;
                        case 'f': b.append('\f'); break;
                        case 'n': b.append('\n'); break;
                        case 'r': b.append('\r'); break;
                        case 't': b.append('\t'); break;
                        case 'u':
                            if (i + 4 > n) throw new JsonException("bad \\u");
                            b.append((char) Integer.parseInt(s.substring(i, i + 4), 16));
                            i += 4; break;
                        default: throw new JsonException("bad escape \\" + e);
                    }
                } else b.append(c);
            }
        }
        Object num() throws JsonException {
            int start = i;
            if (i < n && (s.charAt(i) == '-' || s.charAt(i) == '+')) i++;
            boolean fp = false;
            while (i < n) {
                char c = s.charAt(i);
                if (c >= '0' && c <= '9') { i++; continue; }
                if (c == '.' || c == 'e' || c == 'E' || c == '+' || c == '-') { fp = true; i++; continue; }
                break;
            }
            if (i == start) throw new JsonException("bad number at " + i);
            String t = s.substring(start, i);
            try {
                if (fp) return Double.valueOf(t);
                long v = Long.parseLong(t);
                if (v >= Integer.MIN_VALUE && v <= Integer.MAX_VALUE) return (int) (int) v;
                return v;
            } catch (NumberFormatException e) {
                throw new JsonException("bad number " + t);
            }
        }
    }

    public static String write(Object v) {
        StringBuilder b = new StringBuilder();
        writeValue(b, v);
        return b.toString();
    }

    @SuppressWarnings("unchecked")
    private static void writeValue(StringBuilder b, Object v) {
        if (v == null) { b.append("null"); return; }
        if (v instanceof String) { quote(b, (String) v); return; }
        if (v instanceof Boolean) { b.append(v.toString()); return; }
        if (v instanceof Double) {
            double d = (Double) v;
            if (d == Math.floor(d) && !Double.isInfinite(d)) b.append((long) d);
            else b.append(d);
            return;
        }
        if (v instanceof Number) { b.append(v.toString()); return; }
        if (v instanceof Map) {
            b.append('{');
            boolean first = true;
            for (Map.Entry<String, Object> e : ((Map<String, Object>) v).entrySet()) {
                if (!first) b.append(',');
                first = false;
                quote(b, e.getKey());
                b.append(':');
                writeValue(b, e.getValue());
            }
            b.append('}');
            return;
        }
        if (v instanceof List) {
            b.append('[');
            boolean first = true;
            for (Object o : (List<Object>) v) {
                if (!first) b.append(',');
                first = false;
                writeValue(b, o);
            }
            b.append(']');
            return;
        }
        quote(b, v.toString());
    }

    /** Public JSON string escaper (used by audit lines built manually). */
    public static String quoteStr(String s) {
        StringBuilder b = new StringBuilder();
        quote(b, s == null ? "" : s);
        return b.toString();
    }

    private static void quote(StringBuilder b, String s) {
        b.append('"');
        for (int i = 0; i < s.length(); i++) {
            char c = s.charAt(i);
            switch (c) {
                case '"': b.append("\\\""); break;
                case '\\': b.append("\\\\"); break;
                case '\n': b.append("\\n"); break;
                case '\r': b.append("\\r"); break;
                case '\t': b.append("\\t"); break;
                default:
                    if (c < 0x20) b.append(String.format("\\u%04x", (int) c));
                    else b.append(c);
            }
        }
        b.append('"');
    }

    /** Safe accessors for parsed maps. */
    public static String str(Map<?, ?> m, String k) {
        Object v = m.get(k);
        return v instanceof String ? (String) v : null;
    }

    public static Integer intOf(Map<?, ?> m, String k) {
        Object v = m.get(k);
        if (v instanceof Number) return ((Number) v).intValue();
        if (v instanceof String) { try { return Integer.parseInt((String) v); } catch (Exception e) { return null; } }
        return null;
    }
}
