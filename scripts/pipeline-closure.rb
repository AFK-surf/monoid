# Whether .github/workflows/pipeline.yml runs check-station and check-station-pr alike at two commits (scripts/plan.sh):
# those jobs, every job they need, at any depth, and all the file says for every job. Prints `same` and exits 0
# only then. Anything it cannot read or tell exits 1, and the plan runs the tests.
#   ruby scripts/pipeline-closure.rb BASE HEAD
require "open3"
require "psych"

FILE = ".github/workflows/pipeline.yml"
ROOTS = %w[check-station check-station-pr].freeze
# Not these: the workflow's name, and the jobs, compared one by one.
APART = %w[name jobs].freeze

# A node as nested arrays, each alias (a merge key's too) replaced by what it names. Scalars stay as written, plain or
# quoted: Ruby types them by YAML 1.1 (yes is true, 010 is 8), GitHub does not.
def tree(node, anchors)
  value =
    case node
    when Psych::Nodes::Alias then return anchors.fetch(node.anchor)
    when Psych::Nodes::Scalar then [:scalar, node.tag, node.plain, node.value]
    when Psych::Nodes::Sequence then [:list, node.tag, node.children.map { |n| tree(n, anchors) }]
    when Psych::Nodes::Mapping then [:map, node.tag, node.children.each_slice(2).map { |k, v| [tree(k, anchors), tree(v, anchors)] }]
    else raise "unexpected #{node.class}"
    end
  anchors[node.anchor] = value if node.anchor
  value
end

def fields(map)
  raise "not a mapping" unless map[0] == :map
  pairs = map[2].map { |key, value| [key.fetch(3), value] }
  # (a merge key could bring in or hide a name looked up here)
  raise "a key twice, or merged in" if pairs.map(&:first).uniq.size != pairs.size || pairs.any? { |key, _| key == "<<" }
  pairs.to_h
end

def names(needs)
  case needs[0]
  when :scalar then [needs[3]]
  when :list then needs[2].map { |n| n[0] == :scalar ? n[3] : raise("needs: not a name") }
  else raise "needs: not a name or a list"
  end
end

def closure(commit)
  text, status = Open3.capture2("git", "show", "#{commit}:#{FILE}")
  raise "no #{FILE} at #{commit}" unless status.success?
  documents = Psych.parse_stream(text).children
  raise "not one document" unless documents.size == 1
  top = fields(tree(documents[0].root, {}))
  jobs = fields(top.fetch("jobs"))
  reached = {}
  queue = ROOTS.dup
  while (name = queue.shift)
    next if reached.key?(name)
    reached[name] = jobs.fetch(name)
    needs = fields(reached[name])["needs"]
    queue.concat(names(needs)) if needs
  end
  [top.reject { |key, _| APART.include?(key) }, reached]
end

begin
  raise "usage: pipeline-closure.rb BASE HEAD" unless ARGV.size == 2
  exit 1 unless closure(ARGV[0]) == closure(ARGV[1])
  puts "same"
rescue StandardError => e
  warn "pipeline-closure.rb: #{e.message}"
  exit 1
end
