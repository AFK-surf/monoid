-module(pion_nif_poc).
-export([init/1, sha256_hex/1, canonical_json/1, validate_policy/1]).
-nifs([sha256_hex/1, canonical_json/1, validate_policy/1]).

init(Path) ->
    erlang:load_nif(Path, 0).

sha256_hex(_Bin) ->
    erlang:nif_error(nif_not_loaded).

canonical_json(_Bin) ->
    erlang:nif_error(nif_not_loaded).

validate_policy(_Bin) ->
    erlang:nif_error(nif_not_loaded).
